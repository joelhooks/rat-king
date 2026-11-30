import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { NotDelivered } from "@rat-king/ratking-client/ratking";
import type { HeldDelivery, Peeked } from "@rat-king/ratking-client/ratking";
import { Enrollment, ThreadId } from "@rat-king/ratking-client/t3-enrollment";
import {
  Arbitrary,
  Clock,
  Effect,
  Fiber,
  FiberMap,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { journal } from "../src/t3-journal.ts";
import { discover, relaySeat } from "../src/t3-relay.ts";
import { RelayFault } from "../src/t3-wake.ts";

const record = Schema.decodeUnknownSync(Enrollment)({
  enrolledAt: "2026-01-01T00:00:00.000Z",
  lane: "t3",
  name: "project/t3-01234567",
  project: "project",
  row: "t3-01234567",
});

const thread = Schema.decodeUnknownSync(ThreadId)(
  "mcp:01234567-0123-0123-0123-0123456789ab"
);

const date = "2026-01-01T00:00:00.000Z";

const projection = {
  archived_at: null,
  completed_at: date,
  created_at: date,
  deleted_at: null,
  run_id: "settled",
  updated_at: date,
};

type Follow = Parameters<typeof relaySeat>[0]["follow"];

const mail = (id: number, from: string, verified: boolean): Peeked => ({
  encrypted: false,
  received: {
    body: `body-${id}`,
    cc: false,
    did: `did:example:${from}`,
    from,
    id: `mail-${id}`,
    kind: "message",
    label: Option.none(),
    replyTo: Option.none(),
    summary: Option.none(),
    verified,
  },
  redelivered: false,
  seq: id,
  state: "accepted",
});

const modelStore = Effect.acquireRelease(
  Effect.sync(() => new DatabaseSync(":memory:")),
  (db) =>
    Effect.sync(() => {
      db.close();
    })
).pipe(Effect.map(journal));

interface Model {
  readonly acked: number[];
  readonly notices: string[];
  readonly sent: number[][];
  attempts: number;
}

const launchNever = () => Effect.never;

interface State {
  failAck: boolean;
  gone: boolean;
  ready: boolean;
  settle: string;
  status: string;
  wake: "on" | "off";
}

const modelRig = Effect.gen(function* modelRig() {
  const receipts = yield* modelStore;

  yield* receipts.init;

  const actual: Model = { acked: [], attempts: 0, notices: [], sent: [] };

  const state: State = {
    failAck: false,
    gone: false,
    ready: false,
    settle: "settled",
    status: "idle",
    wake: "off",
  };

  const cursors: number[] = [];

  const thrown = new RelayFault({ reason: "fake T3 show failure" });

  let deliver: HeldDelivery | undefined;

  let ready = Effect.void;

  const follow: Follow = (handler, options) =>
    Effect.sync(() => {
      deliver = handler;
      ({ ready } = options);
      cursors.push(options.afterSeq ?? 0);
    }).pipe(Effect.andThen(Effect.never));

  const add = (id: number, from = "sender", verified = true) =>
    Effect.gen(function* addMail() {
      if (deliver === undefined) {
        return yield* new RelayFault({ reason: "Model reader not started" });
      }

      yield* deliver(
        mail(id, from, verified),
        Effect.gen(function* ackMail() {
          const disposition = yield* receipts
            .seen(record.name, `mail-${id}`)
            .pipe(Effect.orDie);

          expect(disposition).not.toBeNull();

          if (state.failAck) {
            return yield* new NotDelivered({
              code: "NotAttempted",
              reason: "model crash",
            });
          }

          return yield* Effect.sync(() => {
            actual.acked.push(id);
          });
        })
      );

      return yield* ready;
    });

  const loop = relaySeat({
    adapter: {
      check: (_thread, quietMs) =>
        Effect.gen(function* check() {
          if (state.status === "fault") {
            return yield* thrown;
          }

          return state.ready
            ? {
                activeRunId: null,
                checkedAt: yield* Clock.currentTimeMillis,
                pendingRequestCount: 0,
                projectionSchema: 120,
                quietMs,
                quietSince: 0,
                settledRun: state.settle,
                status: "completed",
              }
            : null;
        }),
      projection: () =>
        Effect.sync(() => (state.status === "gone" ? undefined : projection)),
      send: (_thread, text) =>
        Effect.sync(() => {
          actual.attempts += 1;

          const ids = [...text.matchAll(/"id":"mail-(?<id>\d+)"/gu)].map(
            (match) => Number(match.groups?.id)
          );

          if (state.status === "backoff") {
            return null;
          }

          actual.sent.push(ids);

          return {
            delivery: "queued" as const,
            runId: `run-${actual.attempts}`,
            threadId: thread,
          };
        }),
    },
    alarmDesk: (notice) =>
      Effect.sync(() => {
        actual.notices.push(notice);

        return true;
      }),
    follow,
    gone: Effect.sync(() => {
      state.gone = true;
    }),
    readConfig: Effect.sync(() => ({
      threads: { [record.name]: { senders: ["sender"], wake: state.wake } },
      wakesPerHour: 3,
    })),
    receipts,
    record,
    thread,
  });

  return { actual, add, cursors, loop, receipts, state };
});

const tick = TestClock.adjust("15 seconds");

const count = Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 2 }));

it.effect.prop(
  "models a held batch, crash before ack, replay, sender hold and a gone seat",
  [Arbitrary.schema(count)],
  ([size]) =>
    Effect.gen(function* heldModel() {
      const { actual, add, cursors, loop, receipts, state } = yield* modelRig;

      const fiber = yield* Effect.forkScoped(loop);

      yield* tick;

      const ids = Array.from({ length: size }, (_, index) => index + 1);

      yield* Effect.forEach(ids, (id) => add(id), { discard: true });
      yield* add(size + 1, "other");
      yield* add(size + 2, "other");
      yield* add(size + 3, "unknown", false);
      yield* tick;

      expect(actual.acked).toEqual([size + 3]);
      expect(actual.attempts).toBe(0);
      expect(
        actual.notices.filter((notice) => notice.includes("unlisted"))
      ).toHaveLength(1);
      expect(
        actual.notices.filter((notice) => notice.includes("quarantined"))
      ).toHaveLength(1);
      expect(yield* receipts.cursor(record.name)).toBe(0);

      state.wake = "on";
      state.ready = true;
      state.failAck = true;
      yield* tick;

      expect(actual.sent).toEqual([ids]);
      expect(actual.acked).toEqual([size + 3]);

      yield* Fiber.interrupt(fiber);
      state.failAck = false;
      yield* Effect.forkScoped(loop);
      yield* tick;

      expect(cursors).toEqual([0, 0]);

      yield* Effect.forEach(ids, (id) => add(id), { discard: true });
      yield* add(size + 1, "other");
      yield* add(size + 2, "other");
      yield* add(size + 3, "unknown", false);
      yield* tick;

      expect(actual.sent).toEqual([ids]);
      expect(actual.acked).toEqual([size + 3, ...ids, size + 3]);
      expect(yield* receipts.cursor(record.name)).toBe(size);
      expect(actual.notices).toHaveLength(2);

      state.status = "gone";
      yield* tick;

      expect(state.gone).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "models show failure, exponential exit-2 backoff and the hourly cap",
  [Arbitrary.schema(count)],
  ([size]) =>
    Effect.gen(function* capModel() {
      const { actual, add, loop, state } = yield* modelRig;

      state.wake = "on";
      state.ready = true;
      state.status = "fault";
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(size);

      yield* TestClock.adjust("45 seconds");

      expect(actual.attempts).toBe(0);
      expect(
        actual.notices.filter((notice) => notice.includes("consecutive passes"))
      ).toHaveLength(1);

      state.status = "backoff";
      yield* tick;
      expect(actual.attempts).toBe(1);
      yield* tick;
      expect(actual.attempts).toBe(2);
      yield* tick;
      expect(actual.attempts).toBe(2);
      yield* tick;
      expect(actual.attempts).toBe(3);
      yield* TestClock.adjust("5 minutes");
      expect(actual.attempts).toBe(3);
      expect(
        actual.notices.filter((notice) => notice.includes("exit 2"))
      ).toHaveLength(1);
      expect(
        actual.notices.filter((notice) => notice.includes("wake cap"))
      ).toHaveLength(1);
      expect(actual.acked).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "discovers only selected seats and stops readers when selection or enrollment changes",
  [Arbitrary.schema(Schema.Boolean)],
  ([useHostAllowlist]) =>
    Effect.gen(function* discoveryModel() {
      const fibers = yield* FiberMap.make<string>();

      const seats = [{ record, thread }];

      const launch = launchNever;

      yield* discover({
        allowlist: useHostAllowlist ? ["other/t3-01234567"] : [],
        fibers,
        launch,
        seats,
      });
      expect(yield* FiberMap.has(fibers, thread)).toBe(!useHostAllowlist);
      yield* discover({ allowlist: [record.name], fibers, launch, seats });
      expect(yield* FiberMap.has(fibers, thread)).toBe(true);
      yield* discover({ fibers, launch, seats: [] });
      expect(yield* FiberMap.has(fibers, thread)).toBe(false);
    }).pipe(Effect.scoped)
);
