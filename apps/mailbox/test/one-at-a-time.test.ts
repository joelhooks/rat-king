// @effect-diagnostics asyncFunction:off -- The simulated provider and its callers use the runtime's Promise interface.
/* oxlint-disable typescript/promise-function-async -- Provider callbacks return the Promise they are given. */
import { once } from "node:events";

import { it } from "@effect/vitest";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import { Arbitrary, Effect, Layer, Result, Schema } from "effect";
import { expect } from "vitest";

import {
  recipientDid,
  sealed,
} from "../../../packages/envelope/test/helpers.ts";
import { staticResolver } from "../src/auth.ts";
import { failure } from "../src/failure.ts";
import { Caller, handlersLayer } from "../src/mailbox.ts";
import { oneAtATime } from "../src/one-at-a-time.ts";
import { sqliteStore } from "../src/sqlite.ts";
import { MailboxStore } from "../src/store.ts";
import { TestFailure } from "./celld.ts";
import { documents, testStoreFor, unleasedSender } from "./helpers.ts";
import { runWorkerd } from "./workerd.ts";

const Ticks = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(12)
);

const Job = Schema.Struct({
  end: Schema.Literals(["commits", "never starts", "rejects", "throws"]),
  gap: Ticks,
  hold: Ticks,
});

const ticks = async (count: number) => {
  for (let tick = 0; tick < count; tick += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Each turn of the microtask queue is one tick.
    await Promise.resolve();
  }
};

it.effect.prop(
  "every transaction reaches the provider once, one at a time, whatever the others did",
  [Arbitrary.array(Arbitrary.schema(Job), { maxLength: 12, minLength: 3 })],
  ([jobs]) =>
    Effect.gen(function* serial() {
      const takeTurn = oneAtATime("1 minute");
      const started: number[] = [];
      let open = 0;
      let overlaps = 0;

      const operation = (job: typeof Job.Type, index: number) => {
        started.push(index);

        if (job.end === "throws") {
          throw new TestFailure({ message: String(index) });
        }

        const settle = async () => {
          await ticks(job.hold);

          if (job.end === "rejects") {
            throw new TestFailure({ message: String(index) });
          }

          return index;
        };

        return settle();
      };

      const provider =
        (job: typeof Job.Type, index: number) =>
        async (commit: (tx: null) => Promise<number>) => {
          overlaps += open;
          open += 1;

          try {
            if (job.end === "never starts") {
              started.push(index);
              await ticks(job.hold);

              throw new TestFailure({ message: "The caller left" });
            }

            const value = await commit(null);
            await ticks(job.hold);

            return value;
          } finally {
            open -= 1;
          }
        };

      const outcomes = yield* Effect.promise(async () => {
        const turns: Promise<number>[] = [];

        for (const [index, job] of jobs.entries()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- The generated gap decides when each caller arrives.
          await ticks(job.gap);
          turns.push(
            takeTurn(provider(job, index), () => operation(job, index))
          );
        }

        return await Promise.allSettled(turns);
      });

      expect(overlaps).toBe(0);
      expect(started.toSorted((a, b) => a - b)).toEqual(
        jobs.map((_, index) => index)
      );
      expect(outcomes.map(({ status }) => status)).toEqual(
        jobs.map(({ end }) => (end === "commits" ? "fulfilled" : "rejected"))
      );
    })
);

it.live.prop(
  "a transaction the provider drops, or never ends, refuses everyone already in line, and everyone after only while it still runs",
  [
    Arbitrary.schema(
      Schema.Literals(["drops it running", "drops it finished", "never ends"])
    ),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 }))
    ),
  ],
  ([end, waiting]) =>
    Effect.gen(function* lost() {
      const takeTurn = oneAtATime("20 millis");
      const started: number[] = [];
      const stuck = new EventTarget();
      const running = end === "drops it running";

      const send = (index: number) =>
        takeTurn(
          (commit: (tx: null) => Promise<number>) => commit(null),
          async () => {
            started.push(index);
            await ticks(5);

            return index;
          }
        );

      const holder = takeTurn(
        async (commit: (tx: null) => Promise<number>) => {
          void commit(null);
          await ticks(3);

          if (end !== "never ends") {
            throw new TestFailure({ message: "The provider dropped it" });
          }

          return await Promise.race<never>([]);
        },
        async () => {
          if (end !== "drops it finished") {
            await once(stuck, "ends");
          }

          return 0;
        }
      );

      const inLine = yield* Effect.promise(async () => {
        const line = Array.from({ length: waiting }, (_, index) => send(index));

        return await Promise.allSettled(
          end === "never ends" ? [...line, send(waiting)] : [...line, holder]
        );
      });

      const refusal = {
        reason: failure("MailboxUnavailable", 503),
        status: "rejected",
      };

      expect(inLine.slice(0, waiting)).toEqual(
        Array.from({ length: waiting }, () => refusal)
      );
      expect(started).toEqual([]);
      expect(
        yield* Effect.promise(
          async () => await Promise.allSettled([send(10), send(11)])
        )
      ).toEqual(
        [10, 11].map((value) =>
          running ? refusal : { status: "fulfilled", value }
        )
      );
      expect(started).toEqual(running ? [] : [10, 11]);
      expect(
        yield* Effect.promise(() =>
          oneAtATime("20 millis")(
            (commit: (tx: null) => Promise<number>) => commit(null),
            () => Promise.resolve(12)
          )
        )
      ).toBe(12);

      stuck.dispatchEvent(new Event("ends"));

      expect(
        yield* Effect.promise(async () => {
          await ticks(5);

          return await Promise.all([send(12), send(13)]);
        })
      ).toEqual([12, 13]);
    }),
  { arbitrary: { runs: 20 } }
);

it.effect(
  "a send refused before or after its transaction commits ends as one message when it is sent again",
  () =>
    Effect.gen(function* resent() {
      const sample = yield* sealed();

      const docs = yield* documents(
        sample.keys.sender.publicKey,
        sample.keys.recipient.publicKey
      );

      for (const commits of [false, true]) {
        const { sql } = yield* testStoreFor(recipientDid);
        let refuse = true;

        const layer = sqliteStore(sql, recipientDid, undefined, false, {
          transaction: async (operation) => {
            await Promise.resolve();
            const lost = refuse;
            refuse = false;

            if (lost && !commits) {
              throw new TestFailure({ message: "Reset before commit" });
            }

            const value = sql.transaction(operation);

            if (lost) {
              throw new TestFailure({ message: "Reset after commit" });
            }

            return value;
          },
        });

        const handlers = yield* MailboxHandlers.pipe(
          Effect.provide(
            handlersLayer.pipe(
              Layer.provide(layer),
              Layer.provide(staticResolver(docs)),
              Layer.provide(
                Layer.succeed(Caller, {
                  did: sample.envelope.aad.senderDid,
                })
              ),
              Layer.provide(unleasedSender)
            )
          )
        );

        const send = handlers.send({ envelope: sample.envelope });
        const store = yield* MailboxStore.pipe(Effect.provide(layer));

        const saved = store.readTransaction(
          (tx) => tx.unreadThrough(tx.watermark(), 10).length
        );

        expect(Result.isFailure(yield* Effect.result(send))).toBe(true);
        expect(yield* saved).toBe(commits ? 1 : 0);

        const { receipt } = yield* send;

        expect(receipt.message.messageId).toBe(sample.envelope.aad.messageId);
        expect(yield* saved).toBe(1);
      }
    }).pipe(Effect.scoped)
);

it.effect(
  "three mailbox writes started together reach storage one at a time, and the one that throws does not stop the last",
  () =>
    Effect.gen(function* wired() {
      expect(yield* runWorkerd("one-at-a-time-worker.ts")).toBe(0);
    })
);
