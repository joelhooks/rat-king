import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    readonly keyId: Schema.String;
    readonly prefs: Runtime.LexObject<Schema.Struct<{
        readonly allow: Schema.$Array<Schema.String>;
        readonly digest: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly minutes: Schema.Int;
            readonly name: Schema.String;
        }>>>>;
        readonly forward: Schema.$Array<Schema.String>;
        readonly log: Schema.Boolean;
        readonly model: Runtime.LexObject<Schema.Struct<{
            readonly body: Schema.compose<Schema.Literals<readonly ["never", "summary", "full"]>, Schema.String>;
            readonly jev: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly judgment: Schema.String;
                readonly laterBp: Schema.Int;
                readonly nowBp: Schema.Int;
            }>>>;
            readonly kind: Schema.compose<Schema.Literals<readonly ["none", "jev", "service"]>, Schema.String>;
            readonly service: Schema.optionalKey<Schema.String>;
            readonly timeoutMs: Schema.Int;
        }>>;
        readonly mute: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#thread">;
            readonly thread: Schema.String;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#group">;
            readonly group: Schema.String;
        }>>]>>;
        readonly refuse: Schema.$Array<Schema.String>;
        readonly rules: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly id: Schema.String;
            readonly match: Runtime.LexObject<Schema.Struct<{
                readonly from: Schema.optionalKey<Schema.String>;
                readonly project: Schema.optionalKey<Schema.String>;
                readonly type: Schema.optionalKey<Schema.String>;
            }>>;
            readonly minutes: Schema.optionalKey<Schema.Int>;
            readonly note: Schema.optionalKey<Schema.String>;
            readonly route: Schema.compose<Schema.Literals<readonly ["wake", "quiet", "digest", "hide"]>, Schema.String>;
            readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>>>>;
        readonly version: Schema.compose<Schema.Literal<"0.1">, Schema.String>;
    }>>;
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
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly prefs: Runtime.LexObject<Schema.Struct<{
        readonly allow: Schema.$Array<Schema.String>;
        readonly digest: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly minutes: Schema.Int;
            readonly name: Schema.String;
        }>>>>;
        readonly forward: Schema.$Array<Schema.String>;
        readonly log: Schema.Boolean;
        readonly model: Runtime.LexObject<Schema.Struct<{
            readonly body: Schema.compose<Schema.Literals<readonly ["never", "summary", "full"]>, Schema.String>;
            readonly jev: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly judgment: Schema.String;
                readonly laterBp: Schema.Int;
                readonly nowBp: Schema.Int;
            }>>>;
            readonly kind: Schema.compose<Schema.Literals<readonly ["none", "jev", "service"]>, Schema.String>;
            readonly service: Schema.optionalKey<Schema.String>;
            readonly timeoutMs: Schema.Int;
        }>>;
        readonly mute: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#thread">;
            readonly thread: Schema.String;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#group">;
            readonly group: Schema.String;
        }>>]>>;
        readonly refuse: Schema.$Array<Schema.String>;
        readonly rules: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly id: Schema.String;
            readonly match: Runtime.LexObject<Schema.Struct<{
                readonly from: Schema.optionalKey<Schema.String>;
                readonly project: Schema.optionalKey<Schema.String>;
                readonly type: Schema.optionalKey<Schema.String>;
            }>>;
            readonly minutes: Schema.optionalKey<Schema.Int>;
            readonly note: Schema.optionalKey<Schema.String>;
            readonly route: Schema.compose<Schema.Literals<readonly ["wake", "quiet", "digest", "hide"]>, Schema.String>;
            readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>>>>;
        readonly version: Schema.compose<Schema.Literal<"0.1">, Schema.String>;
    }>>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden", "InvalidRequest"];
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
        readonly prefs: Runtime.LexObject<Schema.Struct<{
            readonly allow: Schema.$Array<Schema.String>;
            readonly digest: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly minutes: Schema.Int;
                readonly name: Schema.String;
            }>>>>;
            readonly forward: Schema.$Array<Schema.String>;
            readonly log: Schema.Boolean;
            readonly model: Runtime.LexObject<Schema.Struct<{
                readonly body: Schema.compose<Schema.Literals<readonly ["never", "summary", "full"]>, Schema.String>;
                readonly jev: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                    readonly judgment: Schema.String;
                    readonly laterBp: Schema.Int;
                    readonly nowBp: Schema.Int;
                }>>>;
                readonly kind: Schema.compose<Schema.Literals<readonly ["none", "jev", "service"]>, Schema.String>;
                readonly service: Schema.optionalKey<Schema.String>;
                readonly timeoutMs: Schema.Int;
            }>>;
            readonly mute: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#thread">;
                readonly thread: Schema.String;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#group">;
                readonly group: Schema.String;
            }>>]>>;
            readonly refuse: Schema.$Array<Schema.String>;
            readonly rules: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly id: Schema.String;
                readonly match: Runtime.LexObject<Schema.Struct<{
                    readonly from: Schema.optionalKey<Schema.String>;
                    readonly project: Schema.optionalKey<Schema.String>;
                    readonly type: Schema.optionalKey<Schema.String>;
                }>>;
                readonly minutes: Schema.optionalKey<Schema.Int>;
                readonly note: Schema.optionalKey<Schema.String>;
                readonly route: Schema.compose<Schema.Literals<readonly ["wake", "quiet", "digest", "hide"]>, Schema.String>;
                readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            }>>>>;
            readonly version: Schema.compose<Schema.Literal<"0.1">, Schema.String>;
        }>>;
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
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.attention.putPreferences";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly prefs: Runtime.LexObject<Schema.Struct<{
            readonly allow: Schema.$Array<Schema.String>;
            readonly digest: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly minutes: Schema.Int;
                readonly name: Schema.String;
            }>>>>;
            readonly forward: Schema.$Array<Schema.String>;
            readonly log: Schema.Boolean;
            readonly model: Runtime.LexObject<Schema.Struct<{
                readonly body: Schema.compose<Schema.Literals<readonly ["never", "summary", "full"]>, Schema.String>;
                readonly jev: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                    readonly judgment: Schema.String;
                    readonly laterBp: Schema.Int;
                    readonly nowBp: Schema.Int;
                }>>>;
                readonly kind: Schema.compose<Schema.Literals<readonly ["none", "jev", "service"]>, Schema.String>;
                readonly service: Schema.optionalKey<Schema.String>;
                readonly timeoutMs: Schema.Int;
            }>>;
            readonly mute: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#thread">;
                readonly thread: Schema.String;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#group">;
                readonly group: Schema.String;
            }>>]>>;
            readonly refuse: Schema.$Array<Schema.String>;
            readonly rules: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly id: Schema.String;
                readonly match: Runtime.LexObject<Schema.Struct<{
                    readonly from: Schema.optionalKey<Schema.String>;
                    readonly project: Schema.optionalKey<Schema.String>;
                    readonly type: Schema.optionalKey<Schema.String>;
                }>>;
                readonly minutes: Schema.optionalKey<Schema.Int>;
                readonly note: Schema.optionalKey<Schema.String>;
                readonly route: Schema.compose<Schema.Literals<readonly ["wake", "quiet", "digest", "hide"]>, Schema.String>;
                readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            }>>>>;
            readonly version: Schema.compose<Schema.Literal<"0.1">, Schema.String>;
        }>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.attention.putPreferences";
};
