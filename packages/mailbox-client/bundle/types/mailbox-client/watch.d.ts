import { Context, Duration, Effect, Stream } from "effect";
import { Socket } from "effect/socket";
import { MailboxClientError } from "./error.js";
import type { Batch, ClientConfig, LeaseFence } from "./mailbox.js";
declare const WebSocketPort_base: Context.ServiceClass<WebSocketPort, "@rat-king/mailbox-client/WebSocketPort", {
    readonly connect: (url: string) => Socket.WebSocketLike;
}>;
export declare class WebSocketPort extends WebSocketPort_base {
}
type Asked = "ping" | "quiet" | "renewal";
export interface Unannounced {
    readonly asked: Asked;
    readonly connectedMs: number;
    readonly waitedMs: number;
}
export interface Recheck {
    readonly ask: Effect.Effect<Asked>;
    readonly missed: (error: MailboxClientError) => Effect.Effect<void, MailboxClientError>;
    readonly silent: (connectedMs: number) => Effect.Effect<void>;
    readonly unannounced: (found: Unannounced) => Effect.Effect<void>;
}
export declare const watch: (config: ClientConfig, poll: (afterSeq: number) => Effect.Effect<Batch, MailboxClientError>, afterSeq: number, fence: LeaseFence, onRetry?: (error: MailboxClientError) => Effect.Effect<void>, idlePollInterval?: Duration.Input, recheck?: Recheck) => Stream.Stream<Batch, MailboxClientError>;
export {};
