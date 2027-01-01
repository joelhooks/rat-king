import * as Defs from "../lexicon/defs.js";
import * as Send from "../lexicon/mailbox.send.js";
import { Context, Data, Effect } from "effect";
import { Document } from "./auth.js";
import type { ConsumeOptions, MessageMeta } from "./consume.js";
import { MailboxClientError } from "./error.js";
import type { FeedEvent } from "./feed.js";
import type { RuntimeIdentity } from "./identity.js";
import type { LeaseFence, OpenedMessage, SendOptions } from "./mailbox.js";
import type { RetryObserver } from "./retry-metrics.js";
declare const ownBrand: unique symbol;
export interface OwnIdentity {
    readonly [ownBrand]: true;
}
export declare const ownIdentity: (value: RuntimeIdentity) => Effect.Effect<OwnIdentity, MailboxClientError, never>;
export type PeerDocument = typeof Document.Type;
export type SendOutcome = {
    readonly _tag: "NotAttempted";
    readonly reason: string;
} | {
    readonly _tag: "Rejected";
    readonly error: MailboxClientError;
} | (Pick<Send.OutputValue, "lastAckAt" | "quietWaiting" | "receipt"> & {
    readonly _tag: "Accepted";
}) | {
    readonly _tag: "Uncertain";
    readonly error: MailboxClientError;
};
export declare const SendOutcomes: Data.TaggedEnum.Constructor<SendOutcome>;
export type SendResult = SendOutcome & {
    readonly cc?: SendOutcome;
};
export interface SealOptions {
    readonly encrypt?: boolean;
    readonly replyTo?: Defs.MessageRefValue;
    readonly summary?: string;
    readonly thread?: string;
}
export interface SealedMessage {
    readonly envelope: Defs.EncryptedEnvelopeValue;
    readonly messageId: string;
}
declare const PreparedMailbox_base: Context.ServiceClass<PreparedMailbox, "mailbox/PreparedMailbox", {
    readonly sealPayload: (to: string, body: string, opts?: SealOptions) => Effect.Effect<SealedMessage, MailboxClientError>;
    readonly sendSealed: (envelope: Defs.EncryptedEnvelopeValue, fence?: LeaseFence) => Effect.Effect<SendOutcome>;
}>;
export declare class PreparedMailbox extends PreparedMailbox_base {
}
export declare const seal: (to: string, body: string, opts?: SealOptions | undefined) => Effect.Effect<SealedMessage, MailboxClientError, PreparedMailbox>;
export declare const sendSealed: (envelope: {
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
} & import("../lexicon/runtime.js").LexMap, fence?: LeaseFence | undefined) => Effect.Effect<SendOutcome, never, PreparedMailbox>;
export interface PrepareOptions {
    readonly onRetryMetric?: RetryObserver;
    readonly own: OwnIdentity;
    readonly names?: {
        readonly from: string;
        readonly peers: Readonly<Record<string, string>>;
    };
    readonly peers: readonly PeerDocument[];
    readonly endpoint: string;
    readonly serviceDid: string;
}
export declare const prepare: (options: PrepareOptions) => Effect.Effect<{
    consume: <E, R>(handler: (message: OpenedMessage, meta: MessageMeta) => Effect.Effect<void, E, R>, opts: ConsumeOptions) => Effect.Effect<void, E | MailboxClientError, R>;
    feed: (after: number, limit: number) => Effect.Effect<import("./feed.js").FeedPage, MailboxClientError, never>;
    feedWindow: (after: number | undefined, limit: number) => Effect.Effect<import("./feed.js").WindowPage, MailboxClientError, never>;
    head: Effect.Effect<number, MailboxClientError, never>;
    health: (did: string, name: string) => Effect.Effect<{
        readonly complete: boolean;
        readonly lastAck: number | null;
        readonly lastTurnStartedAt?: number;
        readonly lease: {
            readonly expiresAt: number;
            readonly generation: number;
            readonly holder: string;
            readonly pane: string | null;
        } | null;
        readonly newestWaitingAt?: number | null;
        readonly oldestUndeliveredAt?: number;
        readonly oldestWake: {
            readonly at: number;
            readonly id: string;
            readonly sender: string;
            readonly seq?: number;
        } | null;
        readonly oldestWakeSinceAck?: {
            readonly at: number;
            readonly id: string;
            readonly sender: string;
            readonly seq?: number;
        } | null;
        readonly quietUnacked: number;
        readonly retired?: boolean;
        readonly undelivered?: number;
        readonly waitingSince?: number | null;
    }, MailboxClientError, never>;
    letterState: (letter: Pick<FeedEvent, "id" | "recipient" | "sender">) => Effect.Effect<"listed" | "notHere" | "settled" | "waiting", MailboxClientError, never>;
    mailbox: {
        readonly getPreferences: import("./attention.js").AttentionClient["getPreferences"];
        readonly getStatus: import("./attention.js").AttentionClient["getStatus"];
        readonly putPreferences: import("./attention.js").AttentionClient["putPreferences"];
        readonly putStatus: import("./attention.js").AttentionClient["putStatus"];
        readonly send: (to: string, body: string, opts?: SendOptions) => Effect.Effect<Send.OutputValue, MailboxClientError>;
        readonly list: (params: {
            readonly afterSeq?: number;
            readonly cursor?: string;
            readonly limit?: number;
        }) => Effect.Effect<import("../lexicon/mailbox.list.js").OutputValue, MailboxClientError>;
        readonly poll: (afterSeq: number) => Effect.Effect<import("./mailbox.js").Batch, MailboxClientError>;
        readonly watch: (afterSeq: number, fence: LeaseFence, onRetry?: (error: MailboxClientError) => Effect.Effect<void>, idlePollInterval?: import("effect/Duration").Input, recheck?: import("./watch.js").Recheck) => import("effect/Stream").Stream<import("./mailbox.js").Batch, MailboxClientError>;
        readonly open: (envelope: Defs.EncryptedEnvelopeValue, receipt?: Defs.ReceiptValue) => Effect.Effect<OpenedMessage, MailboxClientError>;
        readonly deliver: (input: import("./mailbox.js").FencedMessage) => Effect.Effect<import("../lexicon/mailbox.deliver.js").OutputValue, MailboxClientError>;
        readonly ack: (input: import("./mailbox.js").FencedMessage) => Effect.Effect<import("../lexicon/mailbox.ack.js").OutputValue, MailboxClientError>;
        readonly lease: {
            readonly acquire: (input: import("./mailbox.js").AcquireRequest) => Effect.Effect<import("../lexicon/runtime.lease.js").MainValue, MailboxClientError>;
            readonly renew: (input: LeaseFence & {
                readonly expiresAt: string;
                readonly renders?: readonly string[];
            }) => Effect.Effect<import("../lexicon/runtime.lease.js").MainValue, MailboxClientError>;
            readonly resolve: (did: string) => Effect.Effect<import("../lexicon/runtime.lease.js").MainValue, MailboxClientError>;
            readonly release: (input: LeaseFence) => Effect.Effect<void, MailboxClientError>;
        };
        readonly putDidDocument: (document: Defs.DidDocumentValue) => Effect.Effect<import("../lexicon/admin.putDidDocument.js").OutputValue, MailboxClientError>;
    };
    open: (envelope: Defs.EncryptedEnvelopeValue, receipt?: Defs.ReceiptValue) => Effect.Effect<OpenedMessage, MailboxClientError>;
    pendingPush: (did: string) => Effect.Effect<{
        readonly notice?: {
            readonly admissionSeq: number;
            readonly body: string;
            readonly environment: "production" | "sandbox";
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly title: string;
            readonly token: string;
        } & import("../lexicon/runtime.js").LexMap;
    } & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
    presence: (did: string) => Effect.Effect<{
        readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly held: boolean;
        readonly lastHeldAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly renders?: readonly string[];
    } & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
    refresh: (did: string, purpose?: "read" | "send" | undefined) => Effect.Effect<{
        readonly authentication: readonly string[];
        readonly id: string;
        readonly keyAgreement: readonly string[];
        readonly verificationMethod: readonly {
            readonly controller: string;
            readonly id: string;
            readonly publicKeyJwk: {
                readonly crv: "P-256";
                readonly d?: never;
                readonly kty: "EC";
                readonly x: string;
                readonly y: string;
            };
        }[];
    }, MailboxClientError, never>;
    resolveLease: (did: string) => Effect.Effect<import("../lexicon/runtime.lease.js").MainValue, MailboxClientError>;
    retirements: () => Effect.Effect<string[], MailboxClientError, never>;
    seal: (to: string, body: string | ((messageId: string) => string), opts?: SendOptions | undefined) => Effect.Effect<{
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
    } & import("../lexicon/runtime.js").LexMap, MailboxClientError | import("../lexicon/xrpc-failure.js").XrpcFailure, never>;
    sealCopy: (envelope: {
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
    } & import("../lexicon/runtime.js").LexMap, did: string) => Effect.Effect<{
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
    } & import("../lexicon/runtime.js").LexMap, MailboxClientError | import("../lexicon/xrpc-failure.js").XrpcFailure, never>;
    sealPayload: (to: string, body: string, opts?: SealOptions | undefined) => Effect.Effect<{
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
        messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
    }, MailboxClientError, never>;
    send: (envelope: {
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
    } & import("../lexicon/runtime.js").LexMap, opts?: {
        readonly cc?: string;
        readonly critical?: boolean;
        readonly fence?: LeaseFence;
        readonly resolvedFrom?: string;
        readonly woke?: boolean;
        readonly wakeReason?: Send.InputValue["wakeReason"];
    } | undefined) => Effect.Effect<SendResult, never, never>;
    sendSealed: (envelope: {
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
    } & import("../lexicon/runtime.js").LexMap, fence?: LeaseFence | undefined, intent?: {
        readonly critical?: boolean;
        readonly resolvedFrom?: string;
        readonly woke: boolean;
        readonly wakeReason: Send.InputValue["wakeReason"];
    } | undefined) => Effect.Effect<{
        readonly _tag: "NotAttempted";
        readonly reason: string;
    } | {
        readonly _tag: "Rejected";
        readonly error: MailboxClientError;
    } | {
        readonly _tag: "Uncertain";
        readonly error: MailboxClientError;
    } | (Pick<{
        readonly lastAckAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly quietWaiting?: number;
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
    } & import("../lexicon/runtime.js").LexMap, "lastAckAt" | "quietWaiting" | "receipt"> & {
        readonly _tag: "Accepted";
    }), never, never>;
    turnHealth: (did: string, name: string, session: string, startsOnly?: boolean) => Effect.Effect<{
        readonly at: string;
        readonly state: string;
        readonly turnId: string;
    } | null, MailboxClientError, never>;
}, MailboxClientError, import("effect/http/HttpClient").HttpClient | import("effect/Scope").Scope>;
export {};
