import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { it } from "@effect/vitest";
import { Effect, Fiber, Logger, Schema, Struct } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { MAIL_MESSAGE, shownAs, shownInHistory } from "../src/pending.ts";
import { waitingDisplay } from "../src/waiting-display.ts";

it.effect.prop(
  "Pi waits for this displayed list without claiming a same-ID letter was read",
  [Schema.Boolean, Schema.Boolean],
  ([triggerTurn, switchAway]) =>
    Effect.gen(function* display() {
      const base = {
        id: "one",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        type: "custom_message" as const,
      };

      const entries: SessionEntry[] = [
        {
          ...base,
          content: "previous",
          customType: MAIL_MESSAGE,
          details: { did: "other", id: "a" },
          display: true,
        },
      ];

      let scans = 0;

      let current = () => {
        scans += 1;

        return entries;
      };

      const sent: SessionEntry[] = [];

      const show = waitingDisplay(
        () => current,
        (notice, options) => {
          expect(options.triggerTurn).toBe(triggerTurn);
          sent.push({ ...base, ...notice, id: "two" });
          entries.push(
            { ...base, ...notice, display: false, id: "hidden" },
            { ...base, ...notice, content: "truncated", id: "short" },
            { ...base, ...notice, details: { ...notice.details }, id: "older" }
          );
        }
      );

      const task = yield* show({
        content: "waiting",
        messages: [
          { did: "first", id: "a" },
          { did: "second", id: "b" },
        ],
        triggerTurn,
      }).pipe(Effect.forkScoped);

      yield* TestClock.adjust("10 seconds");
      expect(scans).toBeLessThan(15);
      expect(task.pollUnsafe()).toBeUndefined();
      expect(sent).toHaveLength(1);

      if (switchAway) {
        current = () => entries;
      }

      entries.push(...sent);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(task)).toBe(!switchAway);
      const shown = shownInHistory(entries);
      expect(shownAs(shown, "a")).toEqual({ did: "other" });
      expect(shown.has("b")).toBe(false);
    })
);

const HOUR = 60 * 60 * 1000;

const decodeLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const Landing = Schema.Union([
  Schema.Struct({
    at: Schema.Int.check(
      Schema.isBetween({ maximum: HOUR - 4000, minimum: 0 })
    ),
    lands: Schema.Literal("in time"),
  }),
  Schema.Struct({
    at: Schema.Int.check(
      Schema.isBetween({ maximum: HOUR * 3, minimum: HOUR + 4000 })
    ),
    lands: Schema.Literals(["late", "never"]),
  }),
]);

it.effect.prop(
  "a list that lands within the hour counts as shown; otherwise Pi stops looking after an hour, says so once and counts nothing",
  [Landing],
  ([{ at, lands }]) =>
    Effect.gen(function* giveUp() {
      const entries: SessionEntry[] = [];
      const queued: SessionEntry[] = [];
      const logged: string[] = [];
      let scans = 0;

      const current = () => {
        scans += 1;

        return entries;
      };

      const show = waitingDisplay(
        () => current,
        (notice) => {
          queued.push({
            ...notice,
            id: "list",
            parentId: null,
            timestamp: "2026-01-01T00:00:00.000Z",
            type: "custom_message",
          });
        }
      );

      const task = yield* show({
        content: "waiting",
        messages: [{ did: "first", id: "a" }],
        triggerTurn: false,
      }).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => {
              logged.push(Logger.formatJson.log(entry));
            }),
          ])
        ),
        Effect.forkScoped
      );

      const land = Effect.sync(() => {
        entries.push(...queued);
      });

      if (lands === "in time") {
        yield* TestClock.adjust(at);
        expect(task.pollUnsafe()).toBeUndefined();
        yield* land;
        yield* TestClock.adjust("2 seconds");
        expect(yield* Fiber.join(task)).toBe(true);
        expect(logged).toEqual([]);

        return;
      }

      yield* TestClock.adjust(HOUR - 4000);
      expect(task.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("8 seconds");
      expect(task.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(task)).toBe(false);
      expect(
        logged.map((line) =>
          Struct.omit(decodeLine(line), ["fiberId", "timestamp"])
        )
      ).toEqual([
        {
          annotations: {},
          level: "WARN",
          message:
            "The earlier mail list did not appear in this session within an hour. Use ratking inbox to see what still waits.",
          spans: {},
        },
      ]);

      const looked = scans;
      yield* TestClock.adjust(at - HOUR);

      if (lands === "late") {
        yield* land;
      }

      yield* TestClock.adjust(HOUR);
      expect(scans).toBe(looked);
      expect(queued).toHaveLength(1);
    }),
  { arbitrary: { runs: 40 } }
);
