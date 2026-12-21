import { EnvelopeFailure } from "../envelope/envelope.js";
import type { ResolveSigningKey } from "../envelope/signed.js";
import { Effect, Schema } from "effect";
export declare const openDelegated: (envelope: {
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
} & import("../lexicon/runtime.js").LexMap, receipt: {
    readonly delegated?: {
        readonly to: string;
        readonly until?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly delegatedFor?: string;
    readonly delegatedTo?: string;
    readonly detail?: string;
    readonly message: {
        readonly cid?: string & import("effect/Brand").Brand<"Lexicon:cid">;
        readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly uri?: string & import("effect/Brand").Brand<"Lexicon:at-uri">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly originalId?: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    readonly recordedAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
    readonly resolvedFrom?: string;
    readonly seq: number;
    readonly state: string;
    readonly via?: {
        readonly desk: string;
        readonly deskDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly pass: {
            readonly record: {
                readonly $type: "sh.ratking.pass";
                readonly desk: string;
                readonly deskDid: string & import("effect/Brand").Brand<"Lexicon:did">;
                readonly exp: number;
                readonly iat: number;
                readonly nonce: string;
                readonly run: string;
                readonly scope: readonly string[];
                readonly v: 1;
                readonly worker: string & import("effect/Brand").Brand<"Lexicon:did">;
            } & import("../lexicon/runtime.js").LexMap;
            readonly signature: string;
        } & import("../lexicon/runtime.js").LexMap;
        readonly run: string;
        readonly worker: string & import("effect/Brand").Brand<"Lexicon:did">;
    } & import("../lexicon/runtime.js").LexMap;
    readonly wakeReason?: string;
    readonly woke?: boolean;
} & import("../lexicon/runtime.js").LexMap, recipientDid: string, resolveSigningKey: ResolveSigningKey) => Effect.Effect<{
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
