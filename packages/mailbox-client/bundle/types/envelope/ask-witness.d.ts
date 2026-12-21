import { Effect, Schema } from "effect";
import type { SealRequest } from "./envelope.js";
import { EnvelopeFailure } from "./failure.js";
export declare const AskWitness: Schema.Struct<{
    readonly inner: Schema.Uint8ArrayFromBase64Url;
    readonly seed: Schema.Uint8ArrayFromBase64Url;
}>;
export type AskWitnessValue = typeof AskWitness.Type;
export declare const sealWitnessedAsk: (request: SealRequest) => Effect.Effect<{
    envelope: {
        readonly aad: {
            readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
            readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
            readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        } & import("../lexicon/runtime.js").LexMap;
        readonly ciphertext: Uint8Array<ArrayBufferLike>;
        readonly enc: Uint8Array<ArrayBufferLike>;
        readonly suite: {
            readonly aeadId: number;
            readonly kdfId: number;
            readonly kemId: number;
        } & import("../lexicon/runtime.js").LexMap;
        readonly version: number;
    } & import("../lexicon/runtime.js").LexMap;
    witness: {
        inner: Uint8Array<ArrayBufferLike>;
        seed: Uint8Array<ArrayBuffer>;
    };
}, EnvelopeFailure | Schema.SchemaError, never>;
export declare const witnessedInner: (envelope: {
    readonly aad: {
        readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
        readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly ciphertext: Uint8Array<ArrayBufferLike>;
    readonly enc: Uint8Array<ArrayBufferLike>;
    readonly suite: {
        readonly aeadId: number;
        readonly kdfId: number;
        readonly kemId: number;
    } & import("../lexicon/runtime.js").LexMap;
    readonly version: number;
} & import("../lexicon/runtime.js").LexMap, recipient: CryptoKey, raw: {
    readonly inner: Uint8Array<ArrayBufferLike>;
    readonly seed: Uint8Array<ArrayBufferLike>;
}) => Effect.Effect<Uint8Array<ArrayBufferLike>, EnvelopeFailure | Schema.SchemaError, never>;
