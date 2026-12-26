import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import * as Waiting from "@rat-king/lexicon/mailbox.waitingState";
import type { Transport } from "@rat-king/lexicon/transport";
import { Effect, Schema } from "effect";

import * as Deadline from "./deadline.ts";
import { MailboxClientError } from "./error.ts";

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

const Page = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      messageId: Schema.String,
      recipientDid: Schema.String,
      recipientSeq: Schema.Int,
      senderDid: Schema.String,
      seq: Schema.Int,
      state: Schema.String,
      time: Schema.String.check(
        Schema.makeFilter((time) => Number.isFinite(Date.parse(time)))
      ),
    })
  ),
});

const isRefusal = Schema.is(
  Schema.Struct({ error: Schema.Literal("InvalidCursor") })
);

export const readFeed = Effect.fn("Mailbox.readFeed")(
  function* readFeed(
    transport: Transport["Service"],
    after: number,
    limit: number
  ) {
    const response = yield* transport.request({
      input: undefined,
      method: "GET",
      nsid: Traffic.Method.nsid,
      params: { cursor: String(after), limit },
    });

    if (response.kind === "json" && isRefusal(response.body)) {
      return "refused";
    }

    if (response.status !== 200 || response.kind !== "json") {
      return yield* new MailboxClientError({ reason: "Mail feed unavailable" });
    }

    const { events } = yield* Schema.decodeUnknownEffect(Page)(response.body);

    return events.map((event) => ({
      at: Date.parse(event.time),
      id: event.messageId,
      number: event.recipientSeq,
      recipient: event.recipientDid,
      sender: event.senderDid,
      seq: event.seq,
      state: event.state,
    }));
  },
  (effect): Effect.Effect<FeedPage, MailboxClientError> =>
    effect.pipe(
      Deadline.timeout("10 seconds"),
      Effect.mapError(
        () => new MailboxClientError({ reason: "Mail feed unavailable" })
      )
    )
);

export type LetterState = Waiting.OutputValue["state"];

export const readLetterState = Effect.fn("Mailbox.readLetterState")(
  function* readLetterState(
    transport: Transport["Service"],
    { id, recipient, sender }: Pick<FeedEvent, "id" | "recipient" | "sender">
  ) {
    const response = yield* transport.request({
      input: undefined,
      method: "GET",
      nsid: Waiting.Method.nsid,
      params: { messageId: id, recipientDid: recipient, senderDid: sender },
    });

    if (response.status !== 200 || response.kind !== "json") {
      return yield* new MailboxClientError({
        reason: "Letter state unavailable",
      });
    }

    const { state } = yield* Schema.decodeUnknownEffect(Waiting.Output)(
      response.body
    );

    return state;
  },
  (effect): Effect.Effect<LetterState, MailboxClientError> =>
    effect.pipe(
      Deadline.timeout("3 seconds"),
      Effect.mapError(
        () => new MailboxClientError({ reason: "Letter state unavailable" })
      )
    )
);
