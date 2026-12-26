import * as Waiting from "../lexicon/mailbox.waitingState.js";
import { Effect } from "effect";
import { MailboxClientError } from "./error.js";
export interface FeedEvent {
    readonly at: number;
    readonly id: string;
    readonly number: number;
    readonly recipient: string;
    readonly sender: string;
    readonly seq: number;
    readonly state: string;
}
export type FeedPage = readonly FeedEvent[] | "refused";
export declare const readFeed: (transport: {
    readonly request: (request: import("../lexicon/transport.js").Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, after: number, limit: number) => Effect.Effect<FeedPage, MailboxClientError, never>;
export type LetterState = Waiting.OutputValue["state"];
export declare const readLetterState: (transport: {
    readonly request: (request: import("../lexicon/transport.js").Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, args_1: Pick<FeedEvent, "id" | "recipient" | "sender">) => Effect.Effect<"listed" | "notHere" | "settled" | "waiting", MailboxClientError, never>;
