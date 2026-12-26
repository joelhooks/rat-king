import { it } from "@effect/vitest";
import type { Response } from "@rat-king/lexicon/transport";
import { DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import { readFeed } from "../src/feed.ts";

const PRIVATE = "private-letter-text";

const Event = Schema.Struct({
  messageId: Schema.String,
  recipientDid: Schema.String,
  recipientSeq: Schema.Int,
  senderDid: Schema.String,
  seq: Schema.Int,
  state: Schema.String,
  time: Schema.DateTimeUtcFromString,
});

const answered = (response: Response) =>
  readFeed({ request: () => Effect.succeed(response) }, 0, 100);

it.effect.prop(
  "The feed read hands on seven fields of each event and never any other",
  [Schema.Array(Event)],
  ([events]) =>
    Effect.gen(function* fields() {
      const page = yield* answered({
        body: {
          cursor: "0",
          events: events.map((event) => ({
            ...event,
            body: PRIVATE,
            later: PRIVATE,
            time: DateTime.formatIso(event.time),
          })),
        },
        kind: "json",
        status: 200,
      });

      expect(page).toStrictEqual(
        events.map((event) => ({
          at: DateTime.toEpochMillis(event.time),
          id: event.messageId,
          number: event.recipientSeq,
          recipient: event.recipientDid,
          sender: event.senderDid,
          seq: event.seq,
          state: event.state,
        }))
      );
    })
);

it.effect.prop(
  "A failed feed read gives one fixed reason and nothing of the answer",
  [Schema.Literals(["broken", "error", "text"])],
  ([kind]) =>
    Effect.gen(function* reasons() {
      const answers = {
        broken: {
          body: { events: [{ body: PRIVATE, state: PRIVATE }] },
          kind: "json",
          status: 200,
        },
        error: { body: { error: PRIVATE }, kind: "json", status: 500 },
        text: { body: PRIVATE, kind: "text", status: 200 },
      } as const;

      const failure = yield* answered(answers[kind]).pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "Mail feed unavailable" });
      expect(JSON.stringify(failure)).not.toContain(PRIVATE);
    })
);
