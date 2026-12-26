import type { Request } from "../lexicon/transport.js";
import { Effect } from "effect";
import { MailboxClientError } from "./error.js";
export declare const listPage: (transport: {
    readonly request: (request: Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, params: {
    readonly afterSeq?: number;
    readonly beforeSeq?: number;
    readonly id?: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly limit?: number;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & import("../lexicon/runtime.js").LexMap) => Effect.Effect<{
    readonly events: readonly (({
        readonly $type: string;
    } & import("../lexicon/runtime.js").LexMap) | ({
        readonly $type: "sh.mschf.ratking.defs#messageEvent";
        readonly admittedAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly envelope: {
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
        readonly previousSeq?: number;
        readonly receipt: {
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
        } & import("../lexicon/runtime.js").LexMap;
        readonly seq: number;
    } & import("../lexicon/runtime.js").LexMap) | ({
        readonly $type: "sh.mschf.ratking.defs#receiptEvent";
        readonly previousSeq?: number;
        readonly receipt: {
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
        } & import("../lexicon/runtime.js").LexMap;
        readonly seq: number;
    } & import("../lexicon/runtime.js").LexMap) | ({
        readonly $type: "sh.mschf.ratking.attention.receipt";
        readonly operation: "putPreferences" | "putStatus";
        readonly previousSeq?: number;
        readonly seq: number;
    } & import("../lexicon/runtime.js").LexMap))[];
    readonly latestSeq: number;
    readonly matchedId?: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly messages?: readonly ({
        readonly admissionSeq: number;
        readonly envelope: {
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
        readonly receipt: {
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
        } & import("../lexicon/runtime.js").LexMap;
    } & import("../lexicon/runtime.js").LexMap)[];
    readonly nextAfterSeq?: number;
    readonly nextBeforeSeq?: number;
} & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
export declare const listWaiting: (transport: {
    readonly request: (request: Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, params: {
    readonly beforeSeq?: number;
    readonly generation?: number;
    readonly leaseId?: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly limit?: number;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    readonly throughSeq?: number;
} & import("../lexicon/runtime.js").LexMap) => Effect.Effect<{
    readonly listed: readonly number[];
    readonly messages: readonly ({
        readonly admissionSeq: number;
        readonly envelope: {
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
        readonly receipt: {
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
        } & import("../lexicon/runtime.js").LexMap;
    } & import("../lexicon/runtime.js").LexMap)[];
    readonly nextBeforeSeq?: number;
    readonly throughSeq: number;
} & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
export declare const confirmListing: (transport: {
    readonly request: (request: Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, input: {
    readonly exceptions: readonly number[];
    readonly generation: number;
    readonly leaseId: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    readonly throughSeq: number;
} & import("../lexicon/runtime.js").LexMap) => Effect.Effect<{
    readonly throughSeq: number;
} & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
export declare const markRead: (transport: {
    readonly request: (request: Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, input: {
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    readonly upToSeq: number;
} & import("../lexicon/runtime.js").LexMap) => Effect.Effect<{
    readonly marked: number;
    readonly more: boolean;
} & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
