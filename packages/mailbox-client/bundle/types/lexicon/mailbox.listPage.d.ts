import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Message: Runtime.LexObject<Schema.Struct<{
    readonly admissionSeq: Schema.Int;
    readonly envelope: Runtime.LexObject<Schema.Struct<{
        readonly aad: Runtime.LexObject<Schema.Struct<{
            readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
        }>>;
        readonly ciphertext: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
        readonly enc: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
        readonly suite: Runtime.LexObject<Schema.Struct<{
            readonly aeadId: Schema.Int;
            readonly kdfId: Schema.Int;
            readonly kemId: Schema.Int;
        }>>;
        readonly version: Schema.Int;
    }>>;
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
export type MessageValue = typeof Message.Type;
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly afterSeq: Schema.optionalKey<Schema.Int>;
    readonly beforeSeq: Schema.optionalKey<Schema.Int>;
    readonly id: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
    readonly limit: Schema.optionalKey<Schema.Int>;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly events: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.defs#messageEvent">;
        readonly admittedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly envelope: Runtime.LexObject<Schema.Struct<{
            readonly aad: Runtime.LexObject<Schema.Struct<{
                readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
                readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
                readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
                readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
                readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
            }>>;
            readonly ciphertext: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
            readonly enc: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
            readonly suite: Runtime.LexObject<Schema.Struct<{
                readonly aeadId: Schema.Int;
                readonly kdfId: Schema.Int;
                readonly kemId: Schema.Int;
            }>>;
            readonly version: Schema.Int;
        }>>;
        readonly previousSeq: Schema.optionalKey<Schema.Int>;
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
        readonly seq: Schema.Int;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.defs#receiptEvent">;
        readonly previousSeq: Schema.optionalKey<Schema.Int>;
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
        readonly seq: Schema.Int;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.attention.receipt">;
        readonly operation: Schema.compose<Schema.Literals<readonly ["putPreferences", "putStatus"]>, Schema.String>;
        readonly previousSeq: Schema.optionalKey<Schema.Int>;
        readonly seq: Schema.Int;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.String;
    }>>]>>;
    readonly latestSeq: Schema.Int;
    readonly matchedId: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
    readonly messages: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly admissionSeq: Schema.Int;
        readonly envelope: Runtime.LexObject<Schema.Struct<{
            readonly aad: Runtime.LexObject<Schema.Struct<{
                readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
                readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
                readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
                readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
                readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
            }>>;
            readonly ciphertext: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
            readonly enc: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
            readonly suite: Runtime.LexObject<Schema.Struct<{
                readonly aeadId: Schema.Int;
                readonly kdfId: Schema.Int;
                readonly kemId: Schema.Int;
            }>>;
            readonly version: Schema.Int;
        }>>;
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
    }>>>>;
    readonly nextAfterSeq: Schema.optionalKey<Schema.Int>;
    readonly nextBeforeSeq: Schema.optionalKey<Schema.Int>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly afterSeq: Schema.optionalKey<Schema.Int>;
    readonly beforeSeq: Schema.optionalKey<Schema.Int>;
    readonly id: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
    readonly limit: Schema.optionalKey<Schema.Int>;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly afterSeq: Schema.optionalKey<Schema.FiniteFromString>;
    readonly beforeSeq: Schema.optionalKey<Schema.FiniteFromString>;
    readonly id: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.FiniteFromString>;
    readonly recipientDid: Schema.String;
}>>>;
export declare const encodeParams: (params: {
    readonly afterSeq?: number;
    readonly beforeSeq?: number;
    readonly id?: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly limit?: number;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly afterSeq?: number;
    readonly beforeSeq?: number;
    readonly id?: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly limit?: number;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "MailboxUnavailable", "InvalidCursor"];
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
    readonly nsid: "sh.mschf.ratking.mailbox.listPage";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly events: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.defs#messageEvent">;
            readonly admittedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly envelope: Runtime.LexObject<Schema.Struct<{
                readonly aad: Runtime.LexObject<Schema.Struct<{
                    readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
                    readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
                    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
                    readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
                    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
                }>>;
                readonly ciphertext: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
                readonly enc: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
                readonly suite: Runtime.LexObject<Schema.Struct<{
                    readonly aeadId: Schema.Int;
                    readonly kdfId: Schema.Int;
                    readonly kemId: Schema.Int;
                }>>;
                readonly version: Schema.Int;
            }>>;
            readonly previousSeq: Schema.optionalKey<Schema.Int>;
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
            readonly seq: Schema.Int;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.defs#receiptEvent">;
            readonly previousSeq: Schema.optionalKey<Schema.Int>;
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
            readonly seq: Schema.Int;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.attention.receipt">;
            readonly operation: Schema.compose<Schema.Literals<readonly ["putPreferences", "putStatus"]>, Schema.String>;
            readonly previousSeq: Schema.optionalKey<Schema.Int>;
            readonly seq: Schema.Int;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.String;
        }>>]>>;
        readonly latestSeq: Schema.Int;
        readonly matchedId: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
        readonly messages: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly admissionSeq: Schema.Int;
            readonly envelope: Runtime.LexObject<Schema.Struct<{
                readonly aad: Runtime.LexObject<Schema.Struct<{
                    readonly expiresAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
                    readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
                    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
                    readonly recipientKeyId: Schema.brand<Schema.String, "Lexicon:uri">;
                    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
                }>>;
                readonly ciphertext: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
                readonly enc: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
                readonly suite: Runtime.LexObject<Schema.Struct<{
                    readonly aeadId: Schema.Int;
                    readonly kdfId: Schema.Int;
                    readonly kemId: Schema.Int;
                }>>;
                readonly version: Schema.Int;
            }>>;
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
        }>>>>;
        readonly nextAfterSeq: Schema.optionalKey<Schema.Int>;
        readonly nextBeforeSeq: Schema.optionalKey<Schema.Int>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly afterSeq: Schema.optionalKey<Schema.Int>;
        readonly beforeSeq: Schema.optionalKey<Schema.Int>;
        readonly id: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
        readonly limit: Schema.optionalKey<Schema.Int>;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.listPage";
};
