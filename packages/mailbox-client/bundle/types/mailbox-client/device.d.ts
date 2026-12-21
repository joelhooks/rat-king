import { Effect } from "effect";
import { MailboxClientError } from "./error.js";
export declare const registerDevice: (transport: {
    readonly request: (request: import("../lexicon/transport.js").Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, input: {
    readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
    readonly environment: "production" | "sandbox";
    readonly token: string;
} & import("../lexicon/runtime.js").LexMap) => Effect.Effect<{
    readonly registered: true;
} & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
export declare const readPendingPush: (transport: {
    readonly request: (request: import("../lexicon/transport.js").Request) => Effect.Effect<import("../lexicon/transport.js").Response, import("../lexicon/transport-failure.js").TransportFailure>;
}, recipientDid: string) => Effect.Effect<{
    readonly notice?: {
        readonly admissionSeq: number;
        readonly body: string;
        readonly environment: "production" | "sandbox";
        readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
        readonly title: string;
        readonly token: string;
    } & import("../lexicon/runtime.js").LexMap;
} & import("../lexicon/runtime.js").LexMap, MailboxClientError, never>;
