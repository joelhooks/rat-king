import { it } from "@effect/vitest";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import type { Sql } from "../src/sqlite.ts";
import {
  appendTraffic,
  trafficGap,
  trafficPage,
  TrafficEntry,
} from "../src/traffic-store.ts";
import { testStore } from "./helpers.ts";
import { runWorkerd } from "./workerd.ts";

const Positive = Schema.Int.check(
  Schema.isBetween({ maximum: 100, minimum: 1 })
);

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Traffic.Output));

it.effect.prop(
  "opting in adds journal bounds, not page bounds, across retries and delayed observations",
  [Arbitrary.schema(Positive)],
  ([size]) =>
    Effect.gen(function* bounds() {
      const { sql } = yield* testStore;

      const empty = decode(
        trafficPage(sql, { window: true }, false).body
      ).window;

      expect(empty).toEqual({
        discardedThrough: 0,
        generation: "legacy",
        high: 0,
      });

      const first = yield* Schema.decodeUnknownEffect(TrafficEntry)({
        ciphertextSize: size,
        messageId: "3jzfcijpj2z2a",
        recipientDid: "did:web:recipient.example.invalid",
        recipientSeq: size,
        senderDid: "did:web:sender.example.invalid",
        seq: size,
        state: "accepted",
        time: "2026-10-06T00:00:02Z",
      });

      let held = false;

      const contested: Sql = {
        exec: (query, ...bindings) => {
          const rows = [...sql.exec(query, ...bindings)];

          if (!held) {
            appendTraffic(sql, [first]);
          }

          return rows;
        },
        transaction: (read) =>
          sql.transaction(() => {
            held = true;

            try {
              return read();
            } finally {
              held = false;
            }
          }),
      };

      expect(
        decode(trafficPage(contested, { window: true }, false).body)
      ).toEqual({ cursor: "0", events: [], window: empty });

      const later = yield* Schema.decodeUnknownEffect(TrafficEntry)({
        ...first,
        recipientSeq: size + 1,
        state: "acked",
        time: "2026-10-06T00:00:01Z",
      });

      appendTraffic(sql, [...Array.from({ length: size }, () => first), later]);
      const changes = () => [...sql.exec("SELECT total_changes() AS changes")];
      const before = changes();
      const plain = decode(trafficPage(sql, {}, false).body);
      expect(plain).not.toHaveProperty("window");
      expect(decode(trafficPage(sql, { window: false }, false).body)).toEqual(
        plain
      );

      const expected = {
        ...empty,
        high: Number(plain.cursor),
        oldest: plain.events[0]?.seq,
        start: first.time,
      };

      const page = decode(
        trafficPage(sql, { limit: 1, window: true }, false).body
      );

      expect(page.window).toEqual(expected);

      const tail = decode(
        trafficPage(
          sql,
          { cursor: page.cursor, generation: page.window?.generation ?? "" },
          false
        ).body
      );

      expect([...page.events, ...tail.events]).toEqual(plain.events);
      expect(tail.window).toEqual(expected);
      expect(
        decode(
          trafficPage(sql, { cursor: tail.cursor, window: true }, false).body
        ).window
      ).toEqual(expected);

      const gap = trafficPage(
        sql,
        { cursor: "0", generation: `other-${size}` },
        false
      );

      expect(gap.status).toBe(410);
      expect(
        yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Traffic.Gap))(
          gap.body
        )
      ).toEqual({
        error: "TrafficGap",
        reason: "generation",
        window: expected,
      });
      expect(changes()).toEqual(before);

      const future = {
        error: "TrafficGap",
        reason: `future-${size}`,
        window: expected,
      };

      expect(yield* Schema.decodeUnknownEffect(Traffic.Gap)(future)).toEqual(
        future
      );
    })
);

it.effect(
  "the mailbox itself enforces access, delegation and checkpoint precedence",
  () =>
    Effect.gen(function* rpc() {
      expect(
        yield* runWorkerd("traffic-window-worker.ts", { DELEGATION: "true" })
      ).toBe(0);
    }),
  30_000
);

it.prop(
  "only an explicit cursor behind the discarded prefix has expired",
  [Arbitrary.schema(Positive), Arbitrary.schema(Positive)],
  ([floor, holes]) => {
    const window = {
      discardedThrough: floor,
      generation: "sample",
      high: floor + holes,
      oldest: floor + holes,
    };

    expect(trafficGap({}, window)).toBeUndefined();
    expect(trafficGap({ cursor: String(floor) }, window)).toBeUndefined();
    expect(trafficGap({ cursor: String(floor - 1) }, window)).toEqual({
      error: "TrafficGap",
      reason: "expired",
      window,
    });
    expect(trafficGap({ cursor: "0" }, window)?.reason).toBe("expired");
  }
);
