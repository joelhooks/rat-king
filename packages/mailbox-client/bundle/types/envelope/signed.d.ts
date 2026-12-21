import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { EnvelopeFailure } from "./failure.js";
export type ResolveSigningKey = (senderDid: string, keyId: string) => Effect.Effect<CryptoKey, EnvelopeFailure>;
export declare const verifySigned: (envelope: {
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
} & import("../lexicon/runtime.js").LexMap, signedBytes: Uint8Array<ArrayBufferLike>, resolveSigningKey: ResolveSigningKey) => Effect.Effect<{
    readonly aad: {
        readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
        readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly body: Uint8Array<ArrayBufferLike>;
    readonly createdAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
    readonly replyTo?: {
        readonly cid?: string & import("effect/Brand").Brand<"Lexicon:cid">;
        readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly uri?: string & import("effect/Brand").Brand<"Lexicon:at-uri">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly suite: {
        readonly aeadId: number;
        readonly kdfId: number;
        readonly kemId: number;
    } & import("../lexicon/runtime.js").LexMap;
    readonly urgent?: true;
    readonly version: number;
} & import("../lexicon/runtime.js").LexMap, EnvelopeFailure | Schema.SchemaError, never>;
export declare const openPlaintext: (envelope: {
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
} & import("../lexicon/runtime.js").LexMap, resolveSigningKey: ResolveSigningKey) => Effect.Effect<{
    readonly aad: {
        readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
        readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly body: Uint8Array<ArrayBufferLike>;
    readonly createdAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
    readonly replyTo?: {
        readonly cid?: string & import("effect/Brand").Brand<"Lexicon:cid">;
        readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly uri?: string & import("effect/Brand").Brand<"Lexicon:at-uri">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly suite: {
        readonly aeadId: number;
        readonly kdfId: number;
        readonly kemId: number;
    } & import("../lexicon/runtime.js").LexMap;
    readonly urgent?: true;
    readonly version: number;
} & import("../lexicon/runtime.js").LexMap, EnvelopeFailure | Schema.SchemaError, never>;
export declare const plaintextBody: (envelope: {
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
} & import("../lexicon/runtime.js").LexMap) => Effect.Effect<string, EnvelopeFailure | Schema.SchemaError, never>;
