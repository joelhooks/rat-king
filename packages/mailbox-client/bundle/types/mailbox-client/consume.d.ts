import * as AttentionReceipt from "../lexicon/attention.receipt.js";
import * as Defs from "../lexicon/defs.js";
import type * as Lease from "../lexicon/runtime.lease.js";
import type { Scope } from "effect";
import { Duration, Effect, Option } from "effect";
import { MailboxClientError } from "./error.js";
import type { Batch, LeaseFence, OpenedMessage, RatKingMailbox } from "./mailbox.js";
import type { RetryObserver } from "./retry-metrics.js";
export declare const consumerMachine: import("xstate").StateMachine<{}, {
    type: string;
}, {
    [x: string]: import("xstate").AnyActor;
}, "acquiring" | "closed" | "consuming" | "releasing" | "retrying" | "waiting", string, unknown, undefined, {
    type: string;
}, never, {
    readonly context: {};
    readonly id: "mailbox-consumer";
    readonly initial: "acquiring";
    readonly states: {
        readonly acquiring: {
            readonly on: {
                readonly ACQUIRED: {
                    readonly target: "consuming";
                };
                readonly HELD: {
                    readonly target: "waiting";
                };
                readonly REFUSED: {
                    readonly target: "closed";
                };
            };
        };
        readonly closed: {
            readonly type: "final";
        };
        readonly consuming: {
            readonly on: {
                readonly LOST: {
                    readonly target: "releasing";
                };
                readonly RETRYING: {
                    readonly target: "retrying";
                };
                readonly STOP: {
                    readonly target: "releasing";
                };
            };
        };
        readonly releasing: {
            readonly on: {
                readonly RELEASED: {
                    readonly target: "closed";
                };
            };
        };
        readonly retrying: {
            readonly on: {
                readonly ACQUIRED: {
                    readonly target: "consuming";
                };
                readonly LOST: {
                    readonly target: "releasing";
                };
                readonly STOP: {
                    readonly target: "releasing";
                };
            };
        };
        readonly waiting: {
            readonly on: {
                readonly RETRY: {
                    readonly target: "acquiring";
                };
            };
        };
    };
} & {
    schemas: {
        rejections: Record<string, import("xstate").StandardSchemaV1<unknown, unknown>>;
    };
}, Record<string, (...args: any[]) => void | {
    context?: any;
    children?: any;
}>, Record<string, import("xstate").AnyActorLogic>, Record<string, Function>, Record<string, number | Function>, never, never> & {
    states: {
        readonly context: {};
        readonly id: "mailbox-consumer";
        readonly initial: "acquiring";
        readonly states: {
            readonly acquiring: {
                readonly on: {
                    readonly ACQUIRED: {
                        readonly target: "consuming";
                    };
                    readonly HELD: {
                        readonly target: "waiting";
                    };
                    readonly REFUSED: {
                        readonly target: "closed";
                    };
                };
            };
            readonly closed: {
                readonly type: "final";
            };
            readonly consuming: {
                readonly on: {
                    readonly LOST: {
                        readonly target: "releasing";
                    };
                    readonly RETRYING: {
                        readonly target: "retrying";
                    };
                    readonly STOP: {
                        readonly target: "releasing";
                    };
                };
            };
            readonly releasing: {
                readonly on: {
                    readonly RELEASED: {
                        readonly target: "closed";
                    };
                };
            };
            readonly retrying: {
                readonly on: {
                    readonly ACQUIRED: {
                        readonly target: "consuming";
                    };
                    readonly LOST: {
                        readonly target: "releasing";
                    };
                    readonly STOP: {
                        readonly target: "releasing";
                    };
                };
            };
            readonly waiting: {
                readonly on: {
                    readonly RETRY: {
                        readonly target: "acquiring";
                    };
                };
            };
        };
    };
} & {
    readonly id: "mailbox-consumer";
    readonly version: undefined;
};
export interface MessageMeta {
    readonly ack: Effect.Effect<void, MailboxClientError>;
    readonly ackOutcome: Effect.Effect<"acked" | "settled" | "delegated" | "expired", MailboxClientError>;
    readonly late?: true;
    readonly redelivered: boolean;
    readonly receiptSeq?: number;
    readonly seq: number;
}
export declare const HELD_RETRY_JITTER_MS = 2000;
export declare const heldRetryDelay: (remaining: number, jitter: number) => number;
export declare const INTAKE_RETRY_FIRST_MS = 250;
export declare const INTAKE_RETRY_CAP_MS = 8000;
export declare const intakeRetryDelay: (attempt: number) => Effect.Effect<Duration.Duration, never, never>;
export interface Skipped {
    readonly messageId: string;
    readonly reason: "expired" | "settled" | "unopenable";
    readonly senderDid: string;
    readonly seq: number;
}
export type Offered = "handled" | Skipped["reason"];
export interface ConsumeOptions {
    readonly heldBatch?: Batch;
    readonly onDrained?: () => Effect.Effect<void, MailboxClientError>;
    readonly onRetryMetric?: RetryObserver;
    readonly onAttentionReceipt?: (receipt: AttentionReceipt.MainValue) => Effect.Effect<void>;
    readonly ackOnReturn?: boolean;
    readonly leaseOnly?: boolean;
    readonly idlePollInterval?: Duration.Input | undefined;
    readonly harness: Lease.MainValue["harness"];
    readonly renders?: readonly string[];
    readonly resume?: LeaseFence;
    readonly acquireAttempt?: string;
    readonly acquireLog?: {
        readonly firstFailure: (reason: string) => boolean;
        readonly recovered: () => number;
    } | undefined;
    readonly onAcquired?: (lease: Lease.MainValue) => Effect.Effect<void, MailboxClientError>;
    readonly afterSeq?: number;
    readonly beside?: (offer: (event: Defs.MessageEventValue) => Effect.Effect<Offered, MailboxClientError>) => Effect.Effect<never, MailboxClientError>;
    readonly onLease?: (lease: Lease.MainValue, progress: boolean, source: "acquire" | "intake" | "renew") => Effect.Effect<void, MailboxClientError, Scope.Scope>;
    readonly onRetry?: (error: MailboxClientError) => Effect.Effect<void>;
    readonly onMissedCheck?: (error: MailboxClientError) => Effect.Effect<void>;
    readonly leaseName?: string;
    readonly failOnHeld?: boolean;
    readonly retryRelease?: boolean;
    readonly renewalPolicy?: "backoff" | undefined;
    readonly unopenable?: (event: Defs.MessageEventValue, error: MailboxClientError, offerAgain: Effect.Effect<void, MailboxClientError>) => Effect.Effect<Option.Option<OpenedMessage>, MailboxClientError>;
    readonly onSkip?: (skipped: Skipped) => Effect.Effect<void>;
    readonly onInvalidSignature?: (event: Defs.MessageEventValue, meta: MessageMeta) => Effect.Effect<void, MailboxClientError>;
    readonly onUnverified?: ConsumeOptions["onInvalidSignature"];
}
export declare const consume: <E, R>(mailbox: typeof RatKingMailbox.Service, did: string, handler: (message: OpenedMessage, meta: MessageMeta) => Effect.Effect<void, E, R>, options: ConsumeOptions) => Effect.Effect<void, E | MailboxClientError, R>;
