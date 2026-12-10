import * as Defs from "../lexicon/defs.js";
import * as Send from "../lexicon/mailbox.send.js";
import { Transport } from "../lexicon/transport.js";
import type { Response as XrpcResponse } from "../lexicon/transport.js";
import { XrpcFailure } from "../lexicon/xrpc-failure.js";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Document, DidResolver } from "./auth.js";
import { MailboxClientError } from "./error.js";
import type { RuntimeIdentity } from "./identity.js";
import type { RetryObserver } from "./retry-metrics.js";
export interface LeaseFence {
    readonly did: string;
    readonly leaseId: string;
    readonly generation: number;
}
export interface SendOptions {
    readonly critical?: boolean;
    readonly woke?: boolean;
    readonly wakeReason?: Send.InputValue["wakeReason"];
    readonly recordType?: string;
    readonly replyTo?: Defs.MessageRefValue;
    readonly expiresAt?: string;
    readonly fence?: LeaseFence;
    readonly urgent?: true;
    readonly encrypt?: boolean;
}
declare const ownBrand: unique symbol;
export interface OwnIdentity {
    readonly [ownBrand]: true;
}
export declare const ownIdentity: (value: RuntimeIdentity) => Effect.Effect<OwnIdentity, MailboxClientError, never>;
export declare const resolveOwnIdentity: (handle: OwnIdentity) => RuntimeIdentity | undefined;
export type PeerDocument = typeof Document.Type;
export type SendOutcome = {
    readonly _tag: "NotAttempted";
    readonly reason: string;
} | {
    readonly _tag: "Rejected";
    readonly error: MailboxClientError;
} | {
    readonly _tag: "Accepted";
    readonly receipt: Send.OutputValue["receipt"];
} | {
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
}, fence?: LeaseFence | undefined) => Effect.Effect<SendOutcome, never, PreparedMailbox>;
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
export declare const prepareSender: (options: PrepareOptions) => Effect.Effect<{
    authLayer: Layer.Layer<Transport, never, import("effect/http/HttpClient").HttpClient>;
    identity: RuntimeIdentity;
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
    resolveLease: (did: string) => Effect.Effect<{
        readonly [x: string]: import("../lexicon/runtime.js").LexValue;
        readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
        readonly expiresAt: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly generation: number;
        readonly harness: {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly $type: string;
        } | {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly $type: "sh.mschf.ratking.runtime.lease#pi";
            readonly executionId?: string;
            readonly paneId?: string;
            readonly sessionId?: string;
        } | {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly $type: "sh.mschf.ratking.runtime.lease#claude";
            readonly executionId?: string;
            readonly paneId?: string;
            readonly sessionId?: string;
        } | {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly $type: "sh.mschf.ratking.runtime.lease#codex";
            readonly executionId?: string;
            readonly paneId?: string;
            readonly sessionId?: string;
        } | {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly $type: "sh.mschf.ratking.runtime.lease#opencode";
            readonly executionId?: string;
            readonly paneId?: string;
            readonly sessionId?: string;
        } | {
            readonly [x: string]: import("../lexicon/runtime.js").LexValue;
            readonly $type: "sh.mschf.ratking.runtime.lease#other";
            readonly executionId?: string;
            readonly kind: string;
            readonly paneId?: string;
            readonly sessionId?: string;
        };
        readonly issuedAt?: string & import("effect/Brand").Brand<"Lexicon:datetime">;
        readonly leaseId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly renders?: readonly string[];
    }, MailboxClientError, never>;
    resolverLayer: Layer.Layer<DidResolver, never, never>;
    seal: (to: string, body: string | ((messageId: string) => string), opts?: SendOptions | undefined) => Effect.Effect<{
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
    }, MailboxClientError | XrpcFailure, never>;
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
    }, MailboxClientError | XrpcFailure, never>;
    sealPayload: (to: string, body: string, opts?: SealOptions | undefined) => Effect.Effect<{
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
        readonly fence?: LeaseFence;
        readonly resolvedFrom?: string;
        readonly woke?: boolean;
        readonly wakeReason?: Send.InputValue["wakeReason"];
    } | undefined) => Effect.Effect<SendResult, never, never>;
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
    }, fence?: LeaseFence | undefined, intent?: {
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
        readonly _tag: "Accepted";
        readonly receipt: Send.OutputValue["receipt"];
    } | {
        readonly _tag: "Uncertain";
        readonly error: MailboxClientError;
    }, never, never>;
    transport: {
        readonly request: (request: import("../lexicon/transport.js").Request) => Effect.Effect<XrpcResponse, import("../lexicon/transport-failure.js").TransportFailure>;
    };
}, MailboxClientError, import("effect/http/HttpClient").HttpClient | import("effect/Scope").Scope>;
export {};
