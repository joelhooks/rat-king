import * as Defs from "../lexicon/defs.js";
import { Effect } from "effect";
import type { ConsumeOptions, MessageMeta } from "./consume.js";
import { MailboxClientError } from "./error.js";
import type { OpenedMessage } from "./mailbox.js";
import type { PrepareOptions } from "./sender.js";
export { ownIdentity, PreparedMailbox, prepareSender, seal, SendOutcomes, sendSealed, } from "./sender.js";
export type { OwnIdentity, PeerDocument, PrepareOptions, SealedMessage, SealOptions, SendOutcome, SendResult, } from "./sender.js";
export declare const prepare: (options: PrepareOptions) => Effect.Effect<{
    consume: <E, R>(handler: (message: OpenedMessage, meta: MessageMeta) => Effect.Effect<void, E, R>, opts: ConsumeOptions) => Effect.Effect<void, E | MailboxClientError, R>;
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
    }, MailboxClientError, never>;
    mailbox: {
        readonly getPreferences: import("./attention.js").AttentionClient["getPreferences"];
        readonly getStatus: import("./attention.js").AttentionClient["getStatus"];
        readonly putPreferences: import("./attention.js").AttentionClient["putPreferences"];
        readonly putStatus: import("./attention.js").AttentionClient["putStatus"];
        readonly send: (to: string, body: string, opts?: import("./sender.js").SendOptions) => Effect.Effect<import("../lexicon/mailbox.send.js").OutputValue, MailboxClientError>;
        readonly list: (params: {
            readonly afterSeq?: number;
            readonly cursor?: string;
            readonly limit?: number;
        }) => Effect.Effect<import("../lexicon/mailbox.list.js").OutputValue, MailboxClientError>;
        readonly poll: (afterSeq: number) => Effect.Effect<import("./mailbox.js").Batch, MailboxClientError>;
        readonly watch: (afterSeq: number, fence: import("./sender.js").LeaseFence, onRetry?: (error: MailboxClientError) => Effect.Effect<void>, idlePollInterval?: import("effect/Duration").Input) => import("effect/Stream").Stream<import("./mailbox.js").Batch, MailboxClientError>;
        readonly open: (envelope: Defs.EncryptedEnvelopeValue, receipt?: Defs.ReceiptValue) => Effect.Effect<OpenedMessage, MailboxClientError>;
        readonly deliver: (input: import("./mailbox.js").FencedMessage) => Effect.Effect<import("../lexicon/mailbox.deliver.js").OutputValue, MailboxClientError>;
        readonly ack: (input: import("./mailbox.js").FencedMessage) => Effect.Effect<import("../lexicon/mailbox.ack.js").OutputValue, MailboxClientError>;
        readonly lease: {
            readonly acquire: (input: import("./mailbox.js").AcquireRequest) => Effect.Effect<import("../lexicon/runtime.lease.js").MainValue, MailboxClientError>;
            readonly renew: (input: import("./sender.js").LeaseFence & {
                readonly expiresAt: string;
                readonly renders?: readonly string[];
            }) => Effect.Effect<import("../lexicon/runtime.lease.js").MainValue, MailboxClientError>;
            readonly resolve: (did: string) => Effect.Effect<import("../lexicon/runtime.lease.js").MainValue, MailboxClientError>;
            readonly release: (input: import("./sender.js").LeaseFence) => Effect.Effect<void, MailboxClientError>;
        };
        readonly putDidDocument: (document: Defs.DidDocumentValue) => Effect.Effect<import("../lexicon/admin.putDidDocument.js").OutputValue, MailboxClientError>;
    };
    open: (envelope: Defs.EncryptedEnvelopeValue, receipt?: Defs.ReceiptValue) => Effect.Effect<OpenedMessage, MailboxClientError>;
    pendingPush: (did: string) => Effect.Effect<{
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly notice?: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly admissionSeq: number;
            readonly body: string;
            readonly environment: "production" | "sandbox";
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly title: string;
            readonly token: string;
        };
    }, MailboxClientError, never>;
    presence: (did: string) => Effect.Effect<{
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly held: boolean;
        readonly lastHeldAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly renders?: readonly string[];
    }, MailboxClientError, never>;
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
    seal: (to: string, body: string | ((messageId: string) => string), opts?: import("./sender.js").SendOptions | undefined) => Effect.Effect<{
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly aad: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
            readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
            readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        };
        readonly ciphertext: Uint8Array<ArrayBufferLike>;
        readonly enc: Uint8Array<ArrayBufferLike>;
        readonly suite: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly aeadId: number;
            readonly kdfId: number;
            readonly kemId: number;
        };
        readonly version: number;
    }, MailboxClientError | import("../lexicon/xrpc-failure.js").XrpcFailure, never>;
    sealCopy: (envelope: {
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly aad: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
            readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
            readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        };
        readonly ciphertext: Uint8Array<ArrayBufferLike>;
        readonly enc: Uint8Array<ArrayBufferLike>;
        readonly suite: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly aeadId: number;
            readonly kdfId: number;
            readonly kemId: number;
        };
        readonly version: number;
    }, did: string) => Effect.Effect<{
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly aad: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
            readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
            readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        };
        readonly ciphertext: Uint8Array<ArrayBufferLike>;
        readonly enc: Uint8Array<ArrayBufferLike>;
        readonly suite: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly aeadId: number;
            readonly kdfId: number;
            readonly kemId: number;
        };
        readonly version: number;
    }, MailboxClientError | import("../lexicon/xrpc-failure.js").XrpcFailure, never>;
    sealPayload: (to: string, body: string, opts?: import("./sender.js").SealOptions | undefined) => Effect.Effect<{
        envelope: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly aad: {
                readonly [x: string]: import("../lexicon/runtime.js").LexValue;
                readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
                readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
                readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
                readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
                readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
            };
            readonly ciphertext: Uint8Array<ArrayBufferLike>;
            readonly enc: Uint8Array<ArrayBufferLike>;
            readonly suite: {
                readonly [x: string]: import("../lexicon/runtime.js").LexValue;
                readonly aeadId: number;
                readonly kdfId: number;
                readonly kemId: number;
            };
            readonly version: number;
        };
        messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
    }, MailboxClientError, never>;
    send: (envelope: {
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly aad: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
            readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
            readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        };
        readonly ciphertext: Uint8Array<ArrayBufferLike>;
        readonly enc: Uint8Array<ArrayBufferLike>;
        readonly suite: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly aeadId: number;
            readonly kdfId: number;
            readonly kemId: number;
        };
        readonly version: number;
    }, opts?: {
        readonly cc?: string;
        readonly critical?: boolean;
        readonly fence?: import("./sender.js").LeaseFence;
        readonly resolvedFrom?: string;
        readonly woke?: boolean;
        readonly wakeReason?: import("../lexicon/mailbox.send.js").InputValue["wakeReason"];
    } | undefined) => Effect.Effect<import("./sender.js").SendResult, never, never>;
    sendSealed: (envelope: {
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly aad: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly expiresAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
            readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
            readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
            readonly recipientKeyId: string & import("effect/Brand").Brand<"Lexicon:uri">;
            readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
        };
        readonly ciphertext: Uint8Array<ArrayBufferLike>;
        readonly enc: Uint8Array<ArrayBufferLike>;
        readonly suite: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly aeadId: number;
            readonly kdfId: number;
            readonly kemId: number;
        };
        readonly version: number;
    }, fence?: import("./sender.js").LeaseFence | undefined, intent?: {
        readonly critical?: boolean;
        readonly resolvedFrom?: string;
        readonly woke: boolean;
        readonly wakeReason: import("../lexicon/mailbox.send.js").InputValue["wakeReason"];
    } | undefined) => Effect.Effect<{
        readonly _tag: "NotAttempted";
        readonly reason: string;
    } | {
        readonly _tag: "Rejected";
        readonly error: MailboxClientError;
    } | {
        readonly _tag: "Accepted";
        readonly receipt: import("../lexicon/mailbox.send.js").OutputValue["receipt"];
    } | {
        readonly _tag: "Uncertain";
        readonly error: MailboxClientError;
    }, never, never>;
    turnHealth: (did: string, name: string, session: string, startsOnly?: boolean) => Effect.Effect<{
        readonly at: string;
        readonly state: string;
        readonly turnId: string;
    } | null, MailboxClientError, never>;
}, MailboxClientError, import("effect/http/HttpClient").HttpClient | import("effect/Scope").Scope>;
