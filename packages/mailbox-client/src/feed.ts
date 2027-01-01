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

const observations = (events: typeof Page.Type.events): readonly FeedEvent[] =>
  events.map((event) => ({
    at: Date.parse(event.time),
    id: event.messageId,
    number: event.recipientSeq,
    recipient: event.recipientDid,
    sender: event.senderDid,
    seq: event.seq,
    state: event.state,
  }));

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

    return observations(events);
  },
  (effect): Effect.Effect<FeedPage, MailboxClientError> =>
    effect.pipe(
      Deadline.timeout("10 seconds"),
      Effect.mapError(
        () => new MailboxClientError({ reason: "Mail feed unavailable" })
      )
    )
);

export type FeedBounds = Pick<
  Traffic.WindowValue,
  "discardedThrough" | "high" | "oldest"
>;

export type WindowPage =
  | { readonly kind: "refused" }
  | { readonly kind: "legacy"; readonly events: readonly FeedEvent[] }
  | {
      readonly kind: "gap";
      readonly reason: "expired" | "generation" | "unknown";
      readonly bounds: FeedBounds;
    }
  | {
      readonly kind: "page";
      readonly events: readonly FeedEvent[];
      readonly bounds: FeedBounds;
    };

const boundsOf = ({
  discardedThrough,
  high,
  oldest,
  start,
}: Traffic.WindowValue): FeedBounds | undefined => {
  if (oldest === undefined) {
    return discardedThrough === high && start === undefined
      ? { discardedThrough, high }
      : undefined;
  }

  return start !== undefined && discardedThrough < oldest && oldest <= high
    ? { discardedThrough, high, oldest }
    : undefined;
};

const unavailable = () =>
  new MailboxClientError({ reason: "Mail feed unavailable" });

const noProgress = Schema.is(
  Schema.Struct({
    cursor: Schema.optionalKey(Schema.Never),
    events: Schema.optionalKey(Schema.Never),
  })
);

const validProgress = (
  { cursor, events }: Traffic.OutputValue,
  from: number,
  limit: number
) =>
  cursor === String(events.at(-1)?.seq ?? from) &&
  events.length <= limit &&
  events.every(({ seq }, i) => seq > (events[i - 1]?.seq ?? from));

const checkedPage = (
  page: Traffic.OutputValue,
  bounds: FeedBounds,
  after: number | undefined,
  limit: number
): WindowPage | undefined => {
  const from = after ?? bounds.discardedThrough;
  const { events } = page;
  const end = events.at(-1)?.seq ?? from;

  if (
    from < bounds.discardedThrough ||
    from > bounds.high ||
    !validProgress(page, from, limit) ||
    end > bounds.high ||
    (events.length < limit && end !== bounds.high) ||
    (bounds.oldest !== undefined &&
      from < bounds.oldest &&
      events[0]?.seq !== bounds.oldest)
  ) {
    return undefined;
  }

  return { bounds, events: observations(events), kind: "page" } as const;
};

export const readWindow = Effect.fn("Mailbox.readWindow")(
  function* readWindow(
    transport: Transport["Service"],
    after: number | undefined,
    limit: number
  ) {
    const response = yield* transport.request({
      input: undefined,
      method: "GET",
      nsid: Traffic.Method.nsid,
      params: {
        ...(after === undefined ? undefined : { cursor: String(after) }),
        limit,
        window: true,
      },
    });

    if (response.kind !== "json") {
      return yield* unavailable();
    }

    const { body, status } = response;

    if (status === 400 && isRefusal(body)) {
      return { kind: "refused" } as const;
    }

    if (status === 410) {
      const gap = yield* Schema.decodeUnknownEffect(Traffic.Gap)(body);
      const bounds = boundsOf(gap.window);

      if (
        !bounds ||
        !noProgress(body) ||
        (gap.reason === "expired" &&
          (after === undefined || after >= bounds.discardedThrough))
      ) {
        return yield* unavailable();
      }

      const reason =
        gap.reason === "expired" || gap.reason === "generation"
          ? gap.reason
          : "unknown";

      return { bounds, kind: "gap", reason } as const;
    }

    if (status !== 200) {
      return yield* unavailable();
    }

    const page = yield* Schema.decodeUnknownEffect(Traffic.Output)(body);

    if (page.window === undefined) {
      if (!validProgress(page, after ?? 0, limit)) {
        return yield* unavailable();
      }

      return { events: observations(page.events), kind: "legacy" } as const;
    }

    const bounds = boundsOf(page.window);

    const checked =
      bounds === undefined
        ? undefined
        : checkedPage(page, bounds, after, limit);

    if (checked === undefined) {
      return yield* unavailable();
    }

    return checked;
  },
  (effect): Effect.Effect<WindowPage, MailboxClientError> =>
    effect.pipe(Deadline.timeout("10 seconds"), Effect.mapError(unavailable))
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
