import { it } from "@effect/vitest";
import type { Response } from "@rat-king/lexicon/transport";
import { DateTime, Effect, Schema } from "effect";
import { expect } from "vitest";

import { readFeed, readWindow } from "../src/feed.ts";

const answer = (response: Response, after?: number) =>
  readWindow(
    {
      request: ({ params }) => {
        expect(params).toEqual(
          after === undefined
            ? { limit: 1, window: true }
            : { cursor: String(after), limit: 1, window: true }
        );

        return Effect.succeed(response);
      },
    },
    after,
    1
  );

it.effect.prop(
  "Only explicit consistent windows establish coverage. Gap reasons never become refusals or replacement checkpoints",
  {
    discarded: Schema.Int.check(
      Schema.isBetween({ maximum: 1_000_000, minimum: 1 })
    ),
    reason: Schema.Literals(["expired", "generation", "future"]),
  },
  ({ discarded, reason }) =>
    Effect.gen(function* windowContract() {
      const window = {
        discardedThrough: discarded,
        generation: "legacy",
        high: discarded,
      };

      const gap = { error: "TrafficGap", reason, window };
      const empty = { cursor: String(discarded), events: [] };

      expect(
        yield* answer({ body: gap, kind: "json", status: 410 }, 0)
      ).toEqual({
        bounds: { discardedThrough: discarded, high: discarded },
        kind: "gap",
        reason: reason === "future" ? "unknown" : reason,
      });
      expect(
        yield* answer({ body: empty, kind: "json", status: 200 }, discarded)
      ).toEqual({ events: [], kind: "legacy" });
      expect(
        yield* answer({ body: empty, kind: "json", status: 200 }, 0).pipe(
          Effect.isFailure
        )
      ).toBe(true);
      expect(
        yield* answer(
          { body: { error: "InvalidCursor" }, kind: "json", status: 400 },
          discarded + 1
        )
      ).toEqual({ kind: "refused" });
      expect(
        yield* answer({ body: { ...empty, window }, kind: "json", status: 200 })
      ).toMatchObject({ events: [], kind: "page" });

      for (const body of [
        { ...gap, ...empty },
        { ...gap, window: { ...window, high: 0 } },
        { ...gap, window: { ...window, oldest: discarded } },
        { ...gap, window: { ...window, high: discarded + 1 } },
      ]) {
        expect(
          yield* answer({ body, kind: "json", status: 410 }, 0).pipe(
            Effect.flip
          )
        ).toMatchObject({ reason: "Mail feed unavailable" });
      }
    })
);

it.effect.prop(
  "Window pages enforce oldest, ordering, complete short pages and the refusal status",
  { start: Schema.Int.check(Schema.isBetween({ maximum: 5000, minimum: 1 })) },
  ({ start }) =>
    Effect.gen(function* malformed() {
      const entry = (seq: number) => ({
        ciphertextSize: 5,
        messageId: "2222222222222",
        recipientDid: "did:web:recipient.invalid",
        recipientSeq: seq - start + 1,
        senderDid: "did:web:sender.invalid",
        seq,
        state: "accepted",
        time: "2026-01-01T00:00:00Z",
      });

      const high = start + 2;

      const window = {
        discardedThrough: 0,
        generation: "legacy",
        high,
        oldest: start,
        start: entry(start).time,
      };

      const attempt = (events: number[], limit: number) =>
        readWindow(
          {
            request: () =>
              Effect.succeed({
                body: {
                  cursor: String(events.at(-1)),
                  events: events.map(entry),
                  window,
                },
                kind: "json",
                status: 200,
              }),
          },
          0,
          limit
        );

      expect((yield* attempt([start, high], 3)).kind).toBe("page");

      for (const request of [
        attempt([high], 1),
        attempt([start], 2),
        attempt([start, high, high - 1], 3),
        answer(
          { body: { error: "InvalidCursor" }, kind: "json", status: 500 },
          high
        ),
      ]) {
        expect(yield* request.pipe(Effect.flip)).toMatchObject({
          reason: "Mail feed unavailable",
        });
      }
    })
);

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
