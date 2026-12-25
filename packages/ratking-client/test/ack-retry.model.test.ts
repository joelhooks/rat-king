import { it } from "@effect/vitest";
import * as Deadline from "@rat-king/mailbox-client/deadline";
import { Clock, Effect, Match, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { ackRetry, ackRetryWait } from "../src/ack-retry.ts";

const LIMIT = 4;

const Step = Schema.Union([
  Schema.TaggedStruct("Add", {
    id: Schema.Literals(["a", "b", "c", "d", "e"]),
  }),
  Schema.TaggedStruct("Server", { up: Schema.Boolean }),
  Schema.TaggedStruct("Wait", {
    seconds: Schema.Int.check(Schema.isBetween({ maximum: 200, minimum: 1 })),
  }),
  Schema.TaggedStruct("Lease", {}),
]);

it.effect.prop(
  "waiting acknowledgements share one timer: a server that is down gets one request a wait however many are waiting, a full list turns new ones away, a new lease forgets them, and all go out once the server is back",
  { steps: Schema.Array(Step).check(Schema.isMaxLength(14)) },
  ({ steps }) =>
    Effect.gen(function* model() {
      const retry = ackRetry(yield* Effect.scope, LIMIT);
      const waiting = new Set<string>();
      let up = false;
      let failed: number[] = [];

      const attempt = (id: string) =>
        Effect.gen(function* tryAck() {
          expect(waiting.has(id)).toBe(true);

          if (up) {
            waiting.delete(id);
          } else {
            failed.push(yield* Clock.currentTimeMillis);
          }

          return up;
        });

      const apply = (step: typeof Step.Type) =>
        Match.valueTags(step, {
          Add: ({ id }) =>
            Effect.gen(function* add() {
              const room = waiting.has(id) || waiting.size < LIMIT;
              expect(yield* retry.add(id, attempt(id))).toBe(room);

              if (room) {
                waiting.add(id);
              }
            }),
          Lease: () =>
            Effect.sync(() => {
              retry.clear();
              waiting.clear();
            }),
          Server: (next) =>
            Effect.sync(() => {
              ({ up } = next);
            }),
          Wait: ({ seconds }) => TestClock.adjust(`${seconds} seconds`),
        });

      yield* Effect.forEach(steps, apply, { discard: true });

      for (const [index, at] of failed.entries()) {
        const before = failed[index - 1];

        if (before !== undefined) {
          expect(at - before).toBeGreaterThanOrEqual(500);
        }
      }

      up = false;
      failed = [];
      const down = waiting.size;
      yield* TestClock.adjust("10 minutes");
      expect(waiting.size).toBe(down);

      if (down > 0) {
        expect(failed.length).toBeGreaterThanOrEqual(6);
        expect(failed.length).toBeLessThanOrEqual(26);
      } else {
        expect(failed).toEqual([]);
      }

      up = true;
      yield* TestClock.adjust("90 seconds");
      expect(waiting.size).toBe(0);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 60 } }
);

it.effect(
  "an acknowledgement that keeps failing doesn't stop the ones behind it",
  () =>
    Effect.gen(function* stuck() {
      const retry = ackRetry(yield* Effect.scope);
      const sent: string[] = [];
      yield* retry.add("stuck", Effect.succeed(false));

      for (const id of ["second", "third"]) {
        yield* retry.add(
          id,
          Effect.sync(() => {
            sent.push(id);

            return true;
          })
        );
      }

      yield* TestClock.adjust("5 seconds");
      expect(sent).toEqual(["second", "third"]);
    }).pipe(Effect.scoped)
);

it.effect(
  "retries outlast the time limit of whatever saw the first failure",
  () =>
    Effect.gen(function* borrowedDeadline() {
      const retry = ackRetry(yield* Effect.scope);
      const left: number[] = [];
      let up = false;

      yield* retry
        .add(
          "a",
          Deadline.remaining.pipe(
            Effect.map((remaining) => {
              left.push(remaining);

              return up;
            })
          )
        )
        .pipe(Deadline.timeout("10 seconds"));

      yield* TestClock.adjust("1 minute");
      up = true;
      yield* TestClock.adjust("90 seconds");
      expect(left.length).toBeGreaterThan(4);
      expect(new Set(left)).toEqual(new Set([Number.POSITIVE_INFINITY]));
    }).pipe(Effect.scoped)
);

it.effect(
  "after a new lease, the first retry waits about a second, not what was left of the old wait",
  () =>
    Effect.gen(function* freshTimer() {
      const retry = ackRetry(yield* Effect.scope);
      const sent: string[] = [];
      yield* retry.add("old", Effect.succeed(false));
      yield* TestClock.adjust("10 minutes");
      retry.clear();

      yield* retry.add(
        "new",
        Effect.sync(() => {
          sent.push("new");

          return true;
        })
      );

      yield* TestClock.adjust("1500 millis");
      expect(sent).toEqual(["new"]);
      yield* TestClock.adjust("10 minutes");
      expect(sent).toEqual(["new"]);
    }).pipe(Effect.scoped)
);

it.effect(
  "a hundred readers that failed in the same second try again spread over at least three quarters of the wait",
  () =>
    Effect.gen(function* spread() {
      for (const [round, wait] of [
        [0, 1000],
        [6, 60_000],
        [40, 60_000],
      ] as const) {
        const waits = yield* Effect.replicateEffect(ackRetryWait(round), 100);
        const earliest = Math.min(...waits);
        const latest = Math.max(...waits);
        expect(earliest).toBeGreaterThanOrEqual(wait / 2);
        expect(latest).toBeLessThanOrEqual(wait * 1.5);
        expect(latest - earliest).toBeGreaterThan(wait * 0.75);
      }
    })
);
