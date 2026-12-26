import { it } from "@effect/vitest";
import * as ListTraffic from "@rat-king/lexicon/mailbox.listTraffic";
import { Transport } from "@rat-king/lexicon/transport";
import {
  Arbitrary,
  Clock,
  Console,
  Duration,
  Effect,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { FOLLOW_INTERVAL, traffic } from "../cli/traffic.ts";
import type { Sql } from "../src/sqlite.ts";
import {
  appendTraffic,
  listTraffic,
  trafficTables,
  TrafficEntry,
} from "../src/traffic-store.ts";
import { Feed, feedLayer, READ_INTERVAL } from "../viewer/feed.ts";
import { testStore } from "./helpers.ts";

const STEP_MS = 500;

const Gaps = Schema.Array(
  Schema.Int.check(Schema.isBetween({ maximum: 12_000, minimum: 0 }))
).check(Schema.isMinLength(1), Schema.isMaxLength(40));

const PAGE = 100;

const Burst = Schema.Int.check(
  Schema.isBetween({ maximum: 250, minimum: PAGE + 1 })
);

const append = (sql: Sql, seq: number) => {
  appendTraffic(sql, [
    Schema.decodeSync(TrafficEntry)({
      ciphertextSize: 29,
      messageId: "3jzfcijpj2z2a",
      recipientDid: "did:web:recipient.example.invalid",
      recipientSeq: seq,
      senderDid: "did:web:sender.example.invalid",
      seq,
      state: "accepted",
      time: "2026-10-06T00:00:00Z",
    }),
  ]);
};

const makeArrivals = Effect.fn("Test.makeArrivals")(function* makeArrivals(
  sql: Sql,
  gaps: readonly number[],
  burst: number
) {
  const arrivals: { readonly at: number; readonly seq: number }[] = [];

  const stream = Stream.fromIterable(gaps.entries()).pipe(
    Stream.mapEffect(([index, gap]) =>
      Effect.gen(function* arrive() {
        yield* Effect.sleep(gap);
        const middle = Math.floor(gaps.length / 2);
        const first = index > middle ? index + burst : index + 1;
        const seq = index === middle ? index + burst : first;

        for (let next = first; next <= seq; next += 1) {
          append(sql, next);
        }

        arrivals.push({ at: yield* Clock.currentTimeMillis, seq });

        return seq;
      })
    )
  );

  const newestBefore = (time: number) =>
    arrivals.findLast(({ at }) => at <= time)?.seq ?? 0;

  return yield* Effect.succeed({ newestBefore, stream });
});

const expectPaced = (reads: readonly number[], interval: number) => {
  for (const [index, at] of reads.slice(1).entries()) {
    expect(at - (reads[index] ?? 0)).toBeGreaterThanOrEqual(interval);
  }
};

it.effect.prop(
  "the viewer reads at most once per interval and never shows a list older than one interval",
  [Arbitrary.schema(Gaps)],
  ([gaps]) =>
    Effect.gen(function* viewerPace() {
      const { sql } = yield* testStore;
      trafficTables(sql);
      const arrivals = yield* makeArrivals(sql, gaps, 1);
      const interval = Duration.toMillis(READ_INTERVAL);
      const reads: number[] = [];

      const source = {
        list: (cursor: number) =>
          Effect.gen(function* list() {
            reads.push(yield* Clock.currentTimeMillis);

            return listTraffic(sql, { cursor: String(cursor), limit: 100 });
          }),
        notices: arrivals.stream.pipe(Stream.concat(Stream.never)),
      };

      yield* Effect.gen(function* observe() {
        const feed = yield* Feed;
        yield* Effect.forkScoped(feed.run);
        const total = gaps.reduce((sum, gap) => sum + gap, 0) + interval;

        for (let elapsed = 0; elapsed <= total; elapsed += STEP_MS) {
          yield* TestClock.adjust(STEP_MS);
          const now = yield* Clock.currentTimeMillis;
          const { watermark } = yield* feed.read;
          expect(watermark ?? 0).toBeGreaterThanOrEqual(
            arrivals.newestBefore(now - interval)
          );
        }

        expect((yield* feed.read).watermark).toBe(gaps.length);
        expectPaced(reads, interval);
      }).pipe(Effect.provide(feedLayer(source)));
    }),
  { arbitrary: { runs: 30 } }
);

it.effect.prop(
  "a following export starts reading at most once per interval and prints every row once, in order, within one interval, also when a burst fills several pages",
  [Arbitrary.schema(Gaps), Arbitrary.schema(Burst)],
  ([gaps, burst]) =>
    Effect.gen(function* exportPace() {
      const { sql } = yield* testStore;
      trafficTables(sql);
      const arrivals = yield* makeArrivals(sql, gaps, burst);
      const interval = Duration.toMillis(FOLLOW_INTERVAL);
      const passes: number[] = [];
      const printed: number[] = [];
      let pageFull = false;

      const transport = Transport.of({
        request: ({ params }) =>
          Effect.gen(function* request() {
            if (!pageFull) {
              passes.push(yield* Clock.currentTimeMillis);
            }

            const { cursor } = yield* Schema.decodeUnknownEffect(
              Schema.Struct({ cursor: Schema.String })
            )(params).pipe(Effect.orDie);

            const page = listTraffic(sql, { cursor, limit: PAGE });
            pageFull = page.events.length === PAGE;

            const body = yield* Schema.encodeEffect(
              Schema.fromJsonString(ListTraffic.Output)
            )(page).pipe(
              Effect.flatMap(
                Schema.decodeEffect(Schema.fromJsonString(Schema.Json))
              ),
              Effect.orDie
            );

            return {
              body,
              kind: "json",
              status: 200,
            };
          }),
      });

      yield* Effect.forkScoped(Stream.runDrain(arrivals.stream));
      yield* Effect.forkScoped(
        traffic({ cursor: "0", follow: true }).pipe(
          Effect.provideService(Transport, transport),
          Effect.provideService(Console.Console, {
            ...console,
            log: (line: string) => {
              printed.push(
                Schema.decodeSync(
                  Schema.fromJsonString(Schema.Struct({ seq: Schema.Int }))
                )(line).seq
              );
            },
          })
        )
      );

      const total = gaps.reduce((sum, gap) => sum + gap, 0) + interval;

      for (let elapsed = 0; elapsed <= total; elapsed += STEP_MS) {
        yield* TestClock.adjust(STEP_MS);
        const now = yield* Clock.currentTimeMillis;
        expect(printed.at(-1) ?? 0).toBeGreaterThanOrEqual(
          arrivals.newestBefore(now - interval)
        );
      }

      expect(printed).toEqual(
        Array.from({ length: gaps.length - 1 + burst }, (_, index) => index + 1)
      );
      expectPaced(passes, interval);
    }),
  { arbitrary: { runs: 30 } }
);
