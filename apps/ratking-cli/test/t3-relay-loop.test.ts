import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { NotDelivered } from "@rat-king/ratking-client/ratking";
import type { HeldDelivery, Peeked } from "@rat-king/ratking-client/ratking";
import { Enrollment, ThreadId } from "@rat-king/ratking-client/t3-enrollment";
import {
  Arbitrary,
  Clock,
  ConfigProvider,
  Effect,
  Fiber,
  FiberMap,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { journal } from "../src/t3-journal.ts";
import { configuration, discover, relaySeat } from "../src/t3-relay.ts";
import { RelayFault } from "../src/t3-wake.ts";

const record = Schema.decodeUnknownSync(Enrollment)({
  desk: "project/pi-desk",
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

const mail = (
  id: number,
  from: string,
  trust: "verified" | "unknown" | "invalid"
): Peeked => {
  const item: Peeked = {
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
      verified: trust === "verified",
    },
    redelivered: false,
    seq: id,
    state: "accepted",
  };

  if (trust === "invalid") {
    Object.assign(item, { invalidSignature: true });
  }

  return item;
};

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
  readonly routed: { desk: string; summary: string }[];
  readonly headers: string[];
  readonly sent: number[][];
  attempts: number;
}

const launchNever = () => Effect.never;

interface State {
  failAck: boolean;
  gone: boolean;
  ready: boolean;
  noticeDesk?: string;
  settle: string;
  status: string;
  wake: "on" | "off";
  noPolicy?: boolean;
}

const modelRig = Effect.gen(function* modelRig() {
  const receipts = yield* modelStore;

  yield* receipts.init;

  const actual: Model = {
    acked: [],
    attempts: 0,
    headers: [],
    notices: [],
    routed: [],
    sent: [],
  };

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

  const add = (
    id: number,
    from = "sender",
    trust: "verified" | "unknown" | "invalid" = "verified"
  ) =>
    Effect.gen(function* addMail() {
      if (deliver === undefined) {
        return yield* new RelayFault({ reason: "Model reader not started" });
      }

      yield* deliver(
        mail(id, from, trust),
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
          actual.headers.push(text.split("\n").slice(0, 2).join("\n"));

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
    readConfig: Effect.sync(() => {
      const config: Effect.Success<
        Parameters<typeof relaySeat>[0]["readConfig"]
      > = { wakesPerHour: 3 };

      if (state.noticeDesk !== undefined) {
        Object.assign(config, { noticeDesk: state.noticeDesk });
      }

      if (state.noPolicy !== true) {
        Object.assign(config, {
          threads: {
            [record.name]: {
              block: ["other"],
              senders: ["other"],
              wake: state.wake,
            },
          },
        });
      }

      return config;
    }),
    receipts,
    record,
    sendNotice: (desk, summary) =>
      Effect.sync(() => {
        actual.routed.push({ desk, summary });

        return true;
      }),
    thread,
  });

  return { actual, add, cursors, loop, receipts, state };
});

const tick = TestClock.adjust("15 seconds");

it.effect(
  "wakes without a thread policy and never sends held notices to the enrollment desk",
  () =>
    Effect.gen(function* defaults() {
      const { actual, add, loop, state } = yield* modelRig;

      state.noPolicy = true;
      state.ready = true;

      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "unknown", "unknown");
      yield* tick;

      expect(actual.attempts).toBe(0);

      yield* add(2, "fleet-sender");
      yield* tick;

      expect(actual.sent).toEqual([[2]]);
      expect(actual.acked).toEqual([2]);
      expect(actual.routed).toEqual([]);
      expect(actual.notices).toEqual([]);
      expect(actual.headers[0]).toContain("Held mail: 1");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "loads legacy sender config and warns once per process about both compatibility keys",
  () =>
    Effect.gen(function* configWarnings() {
      const fs = yield* FileSystem.FileSystem;

      const path = yield* Path.Path;

      const dir = yield* fs.makeTempDirectoryScoped();

      const file = path.join(dir, "relay.json");

      const logs: unknown[] = [];

      yield* fs.writeFileString(
        file,
        JSON.stringify({
          threads: {
            [record.name]: {
              block: ["other"],
              senders: "ignored legacy value",
            },
          },
        })
      );

      const provider = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { RATKING_T3_RELAY_CONFIG: file } })
      );

      const capture = Logger.layer([
        Logger.make(({ message }) => logs.push(message)),
      ]);

      yield* Effect.gen(function* reload() {
        const { read } = yield* configuration;

        const config = yield* read;

        expect(config.threads?.[record.name]?.block).toEqual(["other"]);

        yield* read;
      }).pipe(Effect.provide(Layer.merge(provider, capture)));

      expect(logs.map(String)).toEqual([
        expect.stringContaining("ignores legacy senders"),
        expect.stringContaining("noticeDesk is missing"),
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const count = Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 2 }));

it.effect.prop(
  "models a held batch, crash before ack, replay, blocked and unverified senders, and a gone seat",
  [Arbitrary.schema(count)],
  ([size]) =>
    Effect.gen(function* heldModel() {
      const { actual, add, cursors, loop, receipts, state } = yield* modelRig;

      state.noticeDesk = "example/fleet-desk";

      const fiber = yield* Effect.forkScoped(loop);

      yield* tick;

      const ids = Array.from({ length: size }, (_, index) => index + 1);

      yield* Effect.forEach(ids, (id) => add(id), { discard: true });
      yield* add(size + 1, "other");
      yield* add(size + 2, "other");
      yield* add(size + 3, "unknown", "unknown");
      yield* add(size + 4, "forged", "invalid");
      yield* tick;

      expect(actual.acked).toEqual([size + 4]);
      expect(actual.attempts).toBe(0);
      expect(actual.routed).toEqual([
        {
          desk: "example/fleet-desk",
          summary:
            "T3 relay is holding 1 unsigned or unknown-sender message(s)",
        },
      ]);
      expect(
        actual.notices.filter((notice) => notice.includes("quarantined"))
      ).toHaveLength(1);
      expect(yield* receipts.cursor(record.name)).toBe(0);

      state.wake = "on";
      state.ready = true;
      state.failAck = true;
      yield* tick;

      expect(actual.sent).toEqual([ids]);
      expect(actual.headers[0]?.split("\n").at(1)).toBe(
        "Held mail: 1 unsigned or unknown-sender message(s) not included."
      );
      expect(actual.acked).toEqual([size + 4]);

      yield* Fiber.interrupt(fiber);
      state.failAck = false;
      yield* Effect.forkScoped(loop);
      yield* tick;

      expect(cursors).toEqual([0, 0]);

      yield* Effect.forEach(ids, (id) => add(id), { discard: true });
      yield* add(size + 1, "other");
      yield* add(size + 2, "other");
      yield* add(size + 3, "unknown", "unknown");
      yield* add(size + 4, "forged", "invalid");
      yield* tick;

      expect(actual.sent).toEqual([ids]);
      expect(actual.acked).toEqual([size + 4, ...ids, size + 4]);
      expect(yield* receipts.cursor(record.name)).toBe(size);
      expect(actual.notices).toHaveLength(1);
      expect(actual.routed).toHaveLength(1);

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
