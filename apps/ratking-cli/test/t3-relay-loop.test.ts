import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Directory } from "@rat-king/ratking-client/directory";
import { didFor, secretName } from "@rat-king/ratking-client/name";
import {
  Inbox,
  NotDelivered,
  RatKing,
  T3_PROBE_MARKER,
} from "@rat-king/ratking-client/ratking";
import type { HeldDelivery, Peeked } from "@rat-king/ratking-client/ratking";
import { Enrollment, ThreadId } from "@rat-king/ratking-client/t3-enrollment";
import type { EnrollmentValue } from "@rat-king/ratking-client/t3-enrollment";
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
  Random,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { identity } from "../../../packages/mailbox-client/test/identity.ts";
import { harness } from "../../../packages/pi-ratking/test/harness.ts";
import { journal } from "../src/t3-journal.ts";
import { configuration, discover, relaySeat } from "../src/t3-relay.ts";
import { RelayFault, t3 } from "../src/t3-wake.ts";
import { fakeMailbox, people } from "./fixture.ts";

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
  trust: "verified" | "unknown" | "invalid",
  refs: {
    readonly replyTo?: string;
    readonly thread?: string;
    readonly probe?: boolean;
    readonly cc?: boolean;
    readonly bulk?: string;
  }
): Peeked => {
  const item: Peeked = {
    encrypted: false,
    received: {
      body:
        refs.probe === true
          ? `${T3_PROBE_MARKER}mail-${id}`
          : `body-${id}${refs.bulk ?? ""}`,
      cc: refs.cc ?? false,
      copy: refs.cc ?? false,
      did: `did:example:${from}`,
      from,
      id: `mail-${id}`,
      kind: "message",
      label: Option.none(),
      replyTo: Option.fromNullishOr(refs.replyTo),
      summary: Option.none(),
      verified: trust === "verified",
    },
    redelivered: false,
    seq: id,
    state: "accepted",
  };

  if (refs.thread !== undefined) {
    Object.assign(item.received, { thread: refs.thread });
  }

  if (trust === "invalid") {
    Object.assign(item, { invalidSignature: true });
  }

  return item;
};

const T3_TEXT_LIMIT = 120_000;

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
  readonly texts: string[];
  readonly sent: number[][];
  attempts: number;
}

const launchNever = () => Effect.never;

interface State {
  check?: ReturnType<typeof t3>["check"];
  send?: ReturnType<typeof t3>["send"];
  failAck: boolean;
  gone: boolean;
  quietSince: number;
  allowlist?: readonly string[];
  urgentSenders?: readonly string[];
  ready: boolean;
  noticeDesk?: string;
  threadDesk?: string | undefined;
  settle: string;
  status: string;
  wake: "on" | "off";
  maxHoldMinutes?: number;
  quietMinutes?: number;
  noPolicy?: boolean;
}

const modelRig = Effect.fn("Test.modelRig")(function* makeRig(
  seat: EnrollmentValue = record,
  sentBySelf: Parameters<typeof relaySeat>[0]["sentBySelf"] = () =>
    Effect.succeed(false)
) {
  const receipts = yield* modelStore;

  yield* receipts.init;

  const actual: Model = {
    acked: [],
    attempts: 0,
    headers: [],
    notices: [],
    routed: [],
    sent: [],
    texts: [],
  };

  const state: State = {
    failAck: false,
    gone: false,
    quietSince: -900_000,
    ready: false,
    settle: "settled",
    status: "idle",
    wake: "off",
  };

  const cursors: number[] = [];

  const thrown = new RelayFault({ reason: "fake T3 show failure" });

  let deliver: HeldDelivery | undefined;

  let ready = Effect.void;
  let retrying = Effect.void;
  const sentAt: number[] = [];

  const follow: Follow = (handler, options) =>
    Effect.sync(() => {
      deliver = handler;
      ({ ready, retrying } = options);
      cursors.push(options.afterSeq ?? 0);
    }).pipe(Effect.andThen(Effect.never));

  const add = (
    id: number,
    from = "sender",
    trust: "verified" | "unknown" | "invalid" = "verified",
    refs: Parameters<typeof mail>[3] = {}
  ) =>
    Effect.gen(function* addMail() {
      if (deliver === undefined) {
        return yield* new RelayFault({ reason: "Model reader not started" });
      }

      yield* deliver(
        mail(id, from, trust, refs),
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

  let lostMarker = "";

  const loop = relaySeat({
    adapter: {
      acceptedRun: (target, marker) =>
        Effect.sync(() =>
          target === thread &&
          marker === lostMarker &&
          state.status === "proven"
            ? "recovered"
            : null
        ),
      check: (_thread, quietMs, gate) =>
        Effect.gen(function* check() {
          if (state.check !== undefined) {
            return yield* state.check(_thread, quietMs, gate);
          }

          if (state.status === "fault") {
            return yield* thrown;
          }

          if (state.status === "running") {
            return null;
          }

          const now = yield* Clock.currentTimeMillis;

          return state.ready && now - state.quietSince >= quietMs
            ? {
                activeRunId: null,
                checkedAt: now,
                pendingRequestCount: 0,
                projectionSchema: 120,
                quietMs,
                quietSince: state.quietSince,
                settledRun: state.settle,
                status: "completed",
              }
            : null;
        }),
      projection: () =>
        Effect.sync(() => {
          const projected =
            state.status === "archived"
              ? { ...projection, archived_at: date }
              : { ...projection, run_id: state.settle };

          return Option.getOrUndefined(
            Option.liftPredicate(projected, () => state.status !== "missing")
          );
        }),
      runningSince: () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) =>
            state.status === "running" ? now - 3 * 3_600_000 : null
          )
        ),
      send: (_thread, text, proof) =>
        Effect.gen(function* send() {
          const now = yield* Clock.currentTimeMillis;

          actual.attempts += 1;

          if (state.send !== undefined) {
            return yield* state.send(_thread, text, proof);
          }

          const ids = [...text.matchAll(/"id":"mail-(?<id>\d+)"/gu)].map(
            (match) => Number(match.groups?.id)
          );

          if (state.status === "lost" || state.status === "lost-advanced") {
            if (state.status === "lost-advanced") {
              state.settle = "later";
            }

            lostMarker = text.slice(0, text.indexOf("\n") + 1);

            return yield* new RelayFault({
              reason: "T3 acceptance is unknown",
            });
          }

          if (text.length > T3_TEXT_LIMIT) {
            return yield* new RelayFault({
              reason: "T3 acceptance is unknown",
            });
          }

          if (state.status === "answered") {
            return {
              delivery: "answered" as const,
              requestId: "request-1",
              threadId: thread,
            };
          }

          if (state.status === "backoff") {
            return null;
          }

          sentAt.push(now);
          actual.sent.push(ids);
          actual.texts.push(text);
          actual.headers.push(text.split("\n").slice(0, 2).join("\n"));

          return {
            delivery: "queued" as const,
            runId: `run-${actual.attempts}`,
            threadId: thread,
          };
        }),
    },
    follow,
    gone: Effect.sync(() => {
      state.gone = true;
    }),
    readConfig: Effect.sync(() => {
      const config: Effect.Success<
        Parameters<typeof relaySeat>[0]["readConfig"]
      > = { wakesPerHour: 3 };

      if (state.maxHoldMinutes !== undefined) {
        Object.assign(config, { maxHoldMinutes: state.maxHoldMinutes });
      }

      if (state.quietMinutes !== undefined) {
        Object.assign(config, { quietMinutes: state.quietMinutes });
      }

      if (state.allowlist !== undefined) {
        Object.assign(config, { threadAllowlist: state.allowlist });
      }

      if (state.noticeDesk !== undefined) {
        Object.assign(config, { noticeDesk: state.noticeDesk });
      }

      if (state.noPolicy !== true) {
        const policy = {
          block: ["other"],
          senders: ["other"],
          urgentSenders: state.urgentSenders ?? [],
          wake: state.wake,
        };

        if (state.threadDesk !== undefined) {
          Object.assign(policy, { noticeDesk: state.threadDesk });
        }

        Object.assign(config, { threads: { [record.name]: policy } });
      }

      return config;
    }),
    receipts,
    record: seat,
    sendNotice: (desk, summary) =>
      Effect.sync(() => {
        if (!summary.startsWith("T3 relay is holding")) {
          actual.notices.push(summary);
        }

        actual.routed.push({ desk, summary });

        return true;
      }),
    sentBySelf,
    thread,
  });

  return {
    actual,
    add,
    cursors,
    drain: () => ready,
    loop,
    receipts,
    retry: () => retrying,
    sentAt,
    state,
  };
});

const tick = TestClock.adjust("15 seconds");

it.effect.prop(
  "after an empty drain three consecutive live batches each wake at arrival without reconnecting",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 4000, minimum: 1 }))
    ),
  ],
  ([gap]) =>
    Effect.gen(function* steadyReader() {
      const { actual, add, drain, loop, sentAt, state } = yield* modelRig();

      state.ready = true;
      state.wake = "on";
      yield* Effect.forkScoped(loop);
      yield* TestClock.adjust(1);
      yield* drain();

      for (const id of [1, 2, 3]) {
        state.settle = `settled-${id}`;
        yield* add(id);
        yield* TestClock.adjust(gap);
        expect(sentAt.at(id - 1)).toBe(1 + (id - 1) * gap);
      }

      expect(actual.sent).toEqual([[1], [2], [3]]);
      expect(actual.acked).toEqual([1, 2, 3]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a drained arrival wakes immediately, reconnect replay only acks and missed readiness waits for the watchdog",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 7500, minimum: 1 }))
    ),
  ],
  ([phase]) =>
    Effect.gen(function* arrival() {
      const { actual, add, loop, state, sentAt, retry, drain } =
        yield* modelRig();

      state.ready = true;
      state.wake = "on";
      yield* Effect.forkScoped(loop);
      yield* TestClock.adjust(phase);
      yield* add(1);
      yield* tick;
      expect(sentAt).toEqual([phase]);
      yield* retry();
      yield* add(1);
      yield* TestClock.adjust(1);
      expect(actual.sent).toEqual([[1]]);
      expect(actual.acked).toEqual([1, 1]);
      state.settle = "next";
      state.ready = false;
      yield* add(2);
      yield* TestClock.adjust(1);
      state.ready = true;
      yield* drain();
      yield* tick;
      expect(actual.sent).toEqual([[1], [2]]);
      expect(actual.acked).toEqual([1, 1, 2]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "VIP mail skips quiet time, batches a burst across relay restart, carries ordinary mail and never promotes blocked mail",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 10, minimum: 2 }))
    ),
  ],
  ([size]) =>
    Effect.gen(function* vip() {
      const { actual, add, loop, sentAt, state } = yield* modelRig();
      state.ready = true;
      state.wake = "on";
      state.quietSince = 0;
      state.urgentSenders = ["vip", "other"];
      state.status = "idle";
      const reader = yield* Effect.forkScoped(loop);
      yield* TestClock.adjust(1);
      yield* add(1);
      yield* add(2, "other");
      yield* add(3, "vip", "unknown");
      yield* add(4, "vip");
      yield* TestClock.adjust(1);
      expect(sentAt).toEqual([1]);
      yield* Fiber.interrupt(reader);
      state.settle = "second";
      yield* Effect.forkScoped(loop);
      yield* TestClock.adjust(1);
      const ids = Array.from({ length: size }, (_, i) => i + 5);
      yield* Effect.forEach(ids, (id) => add(id, "vip"), { discard: true });
      yield* TestClock.adjust(59_999 - 2);
      expect(actual.sent).toEqual([[4, 1]]);
      yield* tick;
      expect(actual.sent).toEqual([[4, 1], ids]);
      expect(actual.acked).toEqual([4, 1, ...ids]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);

it.effect.each(["advanced", "unchanged", "legacy next attempt"])(
  "%s thread waits for marker proof after lost receipt without repeating alarms or sending again",
  (mode) =>
    Effect.gen(function* recover() {
      const { actual, add, loop, receipts, state } = yield* modelRig();
      state.wake = "on";
      state.ready = true;

      if (mode === "legacy next attempt") {
        state.settle = "next:mail-1";
      }

      state.status = mode === "unchanged" ? "lost" : "lost-advanced";
      const reader = yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "operator");
      yield* tick;
      expect(actual.attempts).toBe(1);

      yield* TestClock.adjust("3 minutes");
      const noticeCount = mode === "advanced" ? 1 : 2;
      expect(actual.notices).toHaveLength(noticeCount);
      expect(
        actual.notices.filter((notice) =>
          notice.includes("urgent mail still held beyond deadline")
        )
      ).toHaveLength(1);
      yield* Fiber.interrupt(reader);
      yield* TestClock.adjust("2 hours");
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "operator");
      yield* tick;
      expect(actual.notices).toHaveLength(noticeCount);
      expect(actual.acked).toEqual([]);
      expect(yield* receipts.seen(record.name, "mail-1")).toBeNull();
      state.status = "proven";
      yield* tick;
      yield* tick;
      expect(yield* receipts.uncertain(record.name)).toBeNull();
      expect(yield* receipts.seen(record.name, "mail-1")).toBe("accepted");
      expect(actual.acked).toEqual([1]);
      expect(actual.attempts).toBe(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a question answered by the CLI alarms once and stays unresolved without ack or retry after restart",
  () =>
    Effect.gen(function* answered() {
      const { actual, add, loop, receipts, state } = yield* modelRig();
      state.wake = "on";
      state.ready = true;
      state.status = "answered";
      const reader = yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "operator");
      yield* tick;
      expect(actual.notices).toHaveLength(1);
      expect(actual.notices[0]).toContain("answered a pending question");
      yield* Fiber.interrupt(reader);
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "operator");
      yield* TestClock.adjust("3 minutes");
      expect(actual.notices).toHaveLength(2);
      expect(actual.notices[1]).toContain(
        "urgent mail still held beyond deadline"
      );
      expect(actual.attempts).toBe(1);
      expect(actual.acked).toEqual([]);
      expect(yield* receipts.seen(record.name, "mail-1")).toBeNull();
      expect(yield* receipts.uncertain(record.name)).toMatchObject({
        answered: 1,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each(["vip", "sender"])(
  "a held %s batch warns its owner once at the deadline",
  (from) =>
    Effect.gen(function* heldDeadline() {
      const { actual, add, loop, state } = yield* modelRig();
      state.wake = "on";
      state.urgentSenders = ["vip"];
      state.status = "running";
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, from);
      yield* TestClock.adjust((from === "vip" ? 120_000 : 1_020_000) - 1);
      expect(actual.routed).toEqual([]);
      yield* TestClock.adjust(1);
      expect(actual.routed[0]?.desk).toBe(record.desk);
      expect(actual.routed[0]?.summary).toContain(
        "the turn has been running 3 h; long watchers should be durable watches; 1 held, oldest"
      );
      yield* tick;
      expect(actual.routed).toHaveLength(1);
      expect(actual.acked).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "wakes without a thread policy and never sends held notices to the enrollment desk",
  () =>
    Effect.gen(function* defaults() {
      const { actual, add, loop, state } = yield* modelRig();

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

it.effect.prop(
  "a missing projection only fails the pass; three consecutive terminal rows retire and notify",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }))
    ),
  ],
  ([livePasses]) =>
    Effect.gen(function* modelProjection() {
      const { actual, loop, state } = yield* modelRig();

      yield* Effect.forkScoped(loop);
      yield* tick;

      state.status = "archived";
      yield* TestClock.adjust("30 seconds");
      expect(state.gone).toBe(false);

      state.status = "missing";
      yield* tick;
      expect(state.gone).toBe(false);

      state.status = "idle";
      yield* TestClock.adjust(livePasses * 15_000);
      expect(state.gone).toBe(false);

      state.status = "archived";
      yield* TestClock.adjust("30 seconds");
      expect(state.gone).toBe(false);
      yield* tick;
      expect(state.gone).toBe(true);
      expect(actual.routed).toEqual([
        {
          desk: record.desk,
          summary:
            "T3 relay observed a terminal projection across consecutive passes; retiring seat",
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "deskless quarantine stays unacked and unnoted until a fallback desk is configured",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 500, minimum: 1 }))
    ),
  ],
  ([id]) =>
    Effect.gen(function* quarantine() {
      const { desk: _desk, ...deskless } = record;

      const { actual, add, loop, receipts, state } = yield* modelRig(deskless);

      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(id, "forged", "invalid");
      yield* TestClock.adjust("30 seconds");

      const key = `quarantine:mail-${id}`;

      expect(actual.acked).toEqual([]);
      expect(actual.routed).toEqual([]);
      expect(yield* receipts.notice(record.name, key)).toBe(false);

      state.noticeDesk = "project/fallback";
      yield* TestClock.adjust("30 seconds");
      expect(actual.acked).toEqual([id]);
      expect(actual.routed).toEqual([
        {
          desk: state.noticeDesk,
          summary: "T3 relay quarantined mail with an unverified signature",
        },
      ]);
      expect(yield* receipts.notice(record.name, key)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

const quarantined = "T3 relay quarantined mail with an unverified signature";

const holding = "T3 relay is holding 1 unsigned or unknown-sender message(s)";

it.effect.prop(
  "a thread noticeDesk takes alarms and held notices; without one they fall back as before",
  [Arbitrary.schema(Schema.Literals(["none", "switchboard", "example/desk"]))],
  ([choice]) =>
    Effect.gen(function* override() {
      const { actual, add, loop, state } = yield* modelRig();

      state.noticeDesk = "example/fleet-desk";
      state.threadDesk = choice === "none" ? undefined : choice;

      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "forged", "invalid");
      yield* add(2, "unknown", "unknown");
      yield* tick;

      expect(actual.routed).toEqual([
        { desk: state.threadDesk ?? record.desk, summary: quarantined },
        { desk: state.threadDesk ?? state.noticeDesk, summary: holding },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);

it.effect(
  "a thread noticeDesk change between passes moves the alarm recipient",
  () =>
    Effect.gen(function* moved() {
      const { actual, add, loop, state } = yield* modelRig();

      state.threadDesk = "switchboard";

      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "forged", "invalid");
      yield* tick;

      state.threadDesk = undefined;
      yield* add(2, "forged", "invalid");
      yield* tick;

      state.threadDesk = "example/desk";
      yield* add(3, "forged", "invalid");
      yield* tick;

      expect(actual.routed.map(({ desk }) => desk)).toEqual([
        "switchboard",
        record.desk,
        "example/desk",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "posts only an ask reply or verified operator within one pass, with receipts and the shared cap",
  [Arbitrary.schema(Schema.Literals(["parent", "root"]))],
  ([relation]) =>
    Effect.gen(function* urgent() {
      const fs = yield* FileSystem.FileSystem;

      const dir = yield* fs.makeTempDirectoryScoped();

      const mailbox = fakeMailbox([]);

      const who = yield* people;

      const own = yield* identity(
        didFor("did:web:{agent}.agents.example.invalid", {}, record.name)
      );

      const wiring = harness(dir, mailbox.http, [], {
        secrets: new Map([[secretName(record.name), JSON.stringify(own)]]),
      });

      const ask = yield* Effect.gen(function* sendAsk() {
        const inbox = yield* Inbox;

        const ratking = yield* RatKing;

        yield* Directory.use((directory) =>
          directory.record("peer", who.peerDocument)
        );
        yield* inbox.attach(record.name);

        return yield* ratking.ask("peer", "question", "1 second");
      }).pipe(Effect.provide(wiring));

      expect(mailbox.sends).toHaveLength(1);

      yield* Effect.gen(function* relayReply() {
        const inbox = yield* Inbox;

        yield* inbox.attach(record.name);

        const recorded = yield* inbox.sentBySelf(ask.delivered.id);

        expect(recorded).toBe(true);

        const { actual, add, loop, receipts, state } = yield* modelRig(
          record,
          (id) => Effect.succeed(recorded && id === ask.delivered.id)
        );

        state.ready = true;
        state.wake = "on";
        state.quietSince = yield* Clock.currentTimeMillis;

        yield* Effect.forkScoped(loop);
        yield* tick;
        yield* add(1, "peer");
        yield* add(2, "joel", "unknown");
        yield* tick;
        expect(actual.sent).toEqual([]);

        yield* add(
          3,
          "peer",
          "verified",
          relation === "parent"
            ? { replyTo: ask.delivered.id }
            : { thread: ask.delivered.id }
        );
        yield* tick;
        expect(actual.sent).toEqual([[3, 1]]);
        expect(yield* receipts.seen(record.name, "mail-3")).toBe("accepted");

        yield* tick;
        expect(actual.sent).toEqual([[3, 1]]);

        state.settle = "operator-turn";
        yield* add(4, "operator");
        yield* TestClock.adjust("30 seconds");
        expect(actual.sent).toEqual([[3, 1], [4]]);

        state.settle = "operator-turn-2";
        yield* add(5, "joel");
        yield* TestClock.adjust("60 seconds");
        expect(actual.sent).toEqual([[3, 1], [4], [5]]);

        state.settle = "capped";
        yield* add(6, "joel");
        yield* tick;
        expect(actual.acked).toEqual([3, 1, 4, 5]);
        expect(actual.attempts).toBe(3);
        expect(
          yield* receipts.state(record.name, yield* Clock.currentTimeMillis)
        ).toMatchObject({ recent: 3, uncertain: false });
      }).pipe(Effect.provide(wiring));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect(
  "a wake allowlist never acknowledges held mail outside the list",
  () =>
    Effect.gen(function* excludedWake() {
      const { actual, add, loop, state } = yield* modelRig();

      state.ready = true;
      state.wake = "on";
      state.allowlist = ["project/t3-deadbeef"];

      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "operator");
      yield* tick;
      expect(actual.acked).toEqual([]);
      expect(actual.sent).toEqual([]);

      state.allowlist = [record.name];
      yield* tick;
      expect(actual.acked).toEqual([1]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a marked specimen that reaches a normal reader never enters the T3 post or ack batch",
  () =>
    Effect.gen(function* noProbeTurn() {
      const { actual, add, loop, state } = yield* modelRig();

      state.wake = "on";
      state.ready = true;

      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "sender", "verified", { probe: true });
      yield* tick;

      expect(actual.attempts).toBe(0);
      expect(actual.acked).toEqual([]);

      yield* add(2);
      yield* tick;

      expect(actual.sent).toEqual([[2]]);
      expect(actual.acked).toEqual([2]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const count = Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 2 }));

it.effect.prop(
  "models a held batch, crash before ack, replay, blocked and unverified senders, and a gone seat",
  [Arbitrary.schema(count)],
  ([size]) =>
    Effect.gen(function* heldModel() {
      const { actual, add, cursors, loop, receipts, state } = yield* modelRig();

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
          desk: record.desk,
          summary: "T3 relay quarantined mail with an unverified signature",
        },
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
      expect(actual.routed).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

const bytes = (value: string) =>
  Stream.succeed(new TextEncoder().encode(value));

const sendFixture = (seed: (db: DatabaseSync) => void = () => {}) =>
  Effect.gen(function* setup() {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${base}/userdata`);
    const db = new DatabaseSync(`${base}/userdata/statev2.sqlite`);

    try {
      db.exec(`
          CREATE TABLE orchestration_v2_projection_threads (thread_id, archived_at, deleted_at, created_at, updated_at, payload_json);
          CREATE TABLE orchestration_v2_projection_runs (thread_id, run_id, ordinal, status, completed_at, payload_json);
          CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id, status, kind);
          CREATE TABLE orchestration_v2_projection_subagents (thread_id, run_id, status, completion_delivery_state, origin);
          CREATE TABLE orchestration_v2_projection_provider_threads (thread_id, payload_json);
          CREATE TABLE orchestration_v2_projection_turn_items (thread_id, type, status, payload_json, run_id);
          CREATE TABLE orchestration_v2_projection_messages (thread_id, message_id, run_id, role, payload_json);
          INSERT INTO orchestration_v2_projection_threads VALUES ('${thread}', NULL, NULL, '${date}', '${date}', '{}');
          INSERT INTO orchestration_v2_projection_runs VALUES ('${thread}', 'settled', 1, 'completed', '${date}', '{}');
        `);
      seed(db);
    } finally {
      db.close();
    }

    return base;
  });

const fakeExit = (code: number, stdout: string, stderr = "") =>
  ChildProcessSpawner.makeHandle({
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    pid: ChildProcessSpawner.ProcessId(1),
    stderr: bytes(stderr),
    stdin: Sink.drain,
    stdout: bytes(stdout),
    unref: Effect.succeed(Effect.void),
  });

const delegatedFixture = (db: DatabaseSync) => {
  db.exec(`UPDATE orchestration_v2_projection_runs SET ordinal = 3, completed_at = '1969-12-31T23:00:00.000Z';
    INSERT INTO orchestration_v2_projection_runs VALUES ('earlier', '${thread}', 1, 'completed', '1969-12-31T22:00:00.000Z', '{}');
    INSERT INTO orchestration_v2_projection_subagents VALUES
      ('${thread}', 'earlier', 'running', NULL, 'app_owned'),
      ('${thread}', 'settled', 'running', NULL, 'app_owned');
    INSERT INTO orchestration_v2_projection_turn_items VALUES
      ('${thread}', 'subagent', 'running', '{}', 'earlier'),
      ('${thread}', 'subagent', 'running', '{}', 'settled');`);
};

const background = {
  "awaited command": [{ awaited: true, kind: "command" }],
  "delegated task plus awaited command": [
    { kind: "subagent" },
    { awaited: true, kind: "command" },
  ],
  "delegated task plus awaited monitor": [
    { kind: "subagent" },
    { awaited: true, kind: "monitor" },
  ],
  "delegated task plus dev server": [
    { kind: "subagent" },
    { kind: "command" },
    { awaited: false, kind: "monitor" },
  ],
  "interrupted parent": [{ kind: "subagent" }],
  "provider task": [{ kind: "background_task" }],
} as const;

type Background = keyof typeof background;

const backgroundFixture = (work: Background) =>
  sendFixture((db) => {
    db.exec(
      `UPDATE orchestration_v2_projection_runs SET completed_at = '1969-12-31T23:00:00.000Z'`
    );

    if (work === "interrupted parent") {
      db.exec(
        "UPDATE orchestration_v2_projection_runs SET status = 'interrupted'"
      );
    }

    db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)"
    ).run(thread, JSON.stringify({ pendingBackgroundTasks: background[work] }));
  });

const waitingShow = (
  tasks: readonly {
    readonly kind: string;
    readonly awaited?: boolean;
    readonly runId?: string;
  }[],
  latestRunId = "settled"
) =>
  fakeExit(
    0,
    JSON.stringify({
      thread: {
        activeRunId: null,
        archived: false,
        latestRunId,
        pendingBackgroundTasks: tasks,
        pendingRequestCount: 0,
        status: "waiting",
        threadId: thread,
      },
    })
  );

it.effect.each([
  "delegated task plus dev server",
  "awaited command",
  "provider task",
  "interrupted parent",
  "delegated task plus awaited monitor",
  "delegated task plus awaited command",
] as const)(
  "%s preserves operator and urgent-sender delivery but restricts urgent replies",
  (work) =>
    Effect.gen(function* priorityPaths() {
      const base = yield* backgroundFixture(work);
      const adapter = t3("fake-t3", base);

      for (const sender of ["operator", "vip", "peer"]) {
        const { actual, add, loop, state } = yield* modelRig(record, (id) =>
          Effect.succeed(id === "our-ask")
        );

        state.check = adapter.check;
        state.send = adapter.send;
        state.wake = "on";
        state.urgentSenders = ["vip"];
        const commands: string[][] = [];

        const fake = ChildProcessSpawner.make((command) =>
          Effect.sync(() => {
            if (!ChildProcess.isStandardCommand(command)) {
              throw new Error("Unexpected T3 command");
            }

            const args = command.args.map(String);
            commands.push(args);

            return args[1] === "show"
              ? waitingShow(background[work])
              : fakeExit(
                  0,
                  JSON.stringify({
                    delivery: "started",
                    runId: "new",
                    threadId: thread,
                  })
                );
          })
        );

        const reader = yield* Effect.forkScoped(
          loop.pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake)
          )
        );

        yield* tick;
        yield* add(
          1,
          sender,
          "verified",
          sender === "peer" ? { replyTo: "our-ask" } : {}
        );
        yield* tick;
        yield* Fiber.interrupt(reader);
        const priority = sender !== "peer";

        const delivered = priority || work === "delegated task plus dev server";

        expect(commands.some((args) => args[1] === "show")).toBe(!priority);
        expect(actual.attempts).toBe(delivered ? 1 : 0);
        expect(actual.acked).toEqual(delivered ? [1] : []);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  "waiting on delegated tasks",
  "waiting on approval",
  "waiting on a question",
  "unknown wait",
])(
  "urgent ask reply while %s wakes only a completed parent with just delegated work, carrying the held mail",
  (cause) =>
    Effect.gen(function* parked() {
      const base = yield* sendFixture((db) => {
        delegatedFixture(db);

        if (
          cause === "waiting on approval" ||
          cause === "waiting on a question"
        ) {
          db.prepare(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'pending', 'command')"
          ).run(thread);
        }

        if (cause === "waiting on a question") {
          db.prepare(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'pending', 'user_input')"
          ).run(thread);
        }
      });

      const { actual, add, loop, receipts, state } = yield* modelRig(
        record,
        (id) => Effect.succeed(id === "our-ask")
      );

      const adapter = t3("fake-t3", base);
      state.check = adapter.check;
      state.send = adapter.send;
      state.wake = "on";
      const sends: string[][] = [];

      const fake = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("Unexpected T3 command");
          }

          if (command.args[1] === "show") {
            return waitingShow([
              { kind: "subagent", runId: "earlier" },
              {
                kind: cause === "unknown wait" ? "future" : "subagent",
                runId: "settled",
              },
            ]);
          }

          sends.push(command.args.map(String));

          return fakeExit(
            0,
            JSON.stringify({
              delivery: "started",
              messageId: "message:urgent",
              runId: "new",
              threadId: thread,
            })
          );
        })
      );

      yield* Effect.forkScoped(
        loop.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake)
        )
      );
      yield* tick;
      yield* add(1);
      yield* add(3, "peer", "verified", { cc: true });
      yield* tick;
      expect(sends).toEqual([]);
      yield* add(2, "peer", "verified", { replyTo: "our-ask" });
      yield* tick;
      const sent = cause === "waiting on delegated tasks";
      expect(sends).toEqual(
        sent
          ? [["thread", "send", "--base-dir", base, "--json", thread, "-"]]
          : []
      );
      expect(actual.acked).toEqual(sent ? [2, 1, 3] : []);
      expect(yield* receipts.uncertain(record.name)).toBeNull();

      if (sent) {
        const rows = yield* receipts.mail(record.name);
        expect(rows.find((row) => row.mailId === "mail-2")).toMatchObject({
          messageId: "message:urgent",
          runId: "new",
        });
        expect(rows.find((row) => row.mailId === "mail-1")).toMatchObject({
          messageId: "message:urgent",
          runId: "new",
        });
      }

      yield* TestClock.adjust("17 minutes");

      if (sent) {
        expect(actual.notices).toEqual([]);
      } else {
        expect(actual.notices.join("\n")).toContain(
          `held beyond deadline: ${cause}`
        );
      }

      expect(actual.acked).toEqual(sent ? [2, 1, 3] : []);
      expect(sends).toHaveLength(sent ? 1 : 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "a priority turn carries the oldest held ordinary mail within the batch caps, even mail redelivered after a restart",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 1 }))
    ),
    Arbitrary.schema(
      Schema.Literals(["", "x".repeat(9000), "\u6F22".repeat(9000)])
    ),
  ],
  ([size, bulk]) =>
    Effect.gen(function* rideAlong() {
      const { actual, add, loop, state } = yield* modelRig();
      state.ready = true;
      state.wake = "on";
      state.quietSince = 0;
      state.urgentSenders = ["vip"];
      const ordinary = Array.from({ length: size }, (_, index) => index + 1);

      const deliver = Effect.forEach(
        ordinary,
        (id) => add(id, "sender", "verified", { bulk }),
        { discard: true }
      );

      const reader = yield* Effect.forkScoped(loop);
      yield* TestClock.adjust(1);
      yield* deliver;
      yield* tick;
      expect(actual.sent).toEqual([]);
      yield* Fiber.interrupt(reader);

      yield* Effect.forkScoped(loop);
      yield* TestClock.adjust(1);
      yield* deliver;
      yield* tick;
      expect(actual.sent).toEqual([]);

      yield* add(100, "vip");
      yield* tick;
      const [first = []] = actual.sent;
      const carried = first.length - 1;
      expect(first).toEqual([100, ...ordinary.slice(0, carried)]);
      expect(actual.acked).toEqual(first);
      expect(first.length).toBeLessThanOrEqual(32);
      const [sent = ""] = actual.texts;
      expect(sent.length).toBeLessThanOrEqual(110_000);
      expect(Buffer.byteLength(sent)).toBeLessThan(129 * 1024);

      if (carried < size) {
        const next = `${sent}${bulk}`;

        expect(
          first.length === 32 ||
            next.length > 109_000 ||
            Buffer.byteLength(next) > 127 * 1024
        ).toBe(true);
      }

      yield* TestClock.adjust("2 minutes");
      expect(actual.attempts).toBe(1);
      state.settle = "second";
      yield* add(101, "vip");
      yield* tick;
      expect(actual.sent[1]?.slice(0, 2)).toEqual(
        carried < size ? [101, carried + 1] : [101]
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "on a thread that never goes quiet, ordinary mail leaves at the first idle point past the maximum hold and never mid-turn",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 14, minimum: 0 }))
    ),
    Arbitrary.schema(Schema.Literals(["default", 20, 45, 61])),
  ],
  ([arrival, setting]) =>
    Effect.gen(function* maximumHold() {
      const { actual, add, loop, sentAt, state } = yield* modelRig();
      const minute = 60_000;
      const maximum = setting === "default" ? 30 : setting;
      state.wake = "on";
      state.ready = true;

      if (setting !== "default") {
        state.maxHoldMinutes = setting;
      }

      yield* Effect.forkScoped(loop);

      for (let at = 0; at < 120; at += 1) {
        const turn = Math.floor(at / 15);
        state.status = at % 15 < 10 ? "running" : "idle";
        state.settle = `turn-${turn}`;
        state.quietSince = (turn * 15 + 10) * minute;
        yield* TestClock.adjust("30 seconds");

        if (at === arrival) {
          yield* add(1);
        }

        yield* TestClock.adjust("30 seconds");
      }

      const due = arrival + 0.5 + maximum;
      const idleFrom = Math.floor(due / 15) * 15 + 10;
      const expected = Math.max(due, idleFrom) * minute;
      expect(actual.sent).toEqual([[1]]);
      expect(sentAt[0]).toBeGreaterThanOrEqual(expected);
      expect(sentAt[0]).toBeLessThanOrEqual(expected + 15_000);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 16 } }
);

const none: readonly { readonly kind: string; readonly awaited?: boolean }[] =
  [];

const Held = Schema.Literals([
  "a pull request watch",
  "a pull request watch and an awaited command",
  "a pull request watch and an awaited monitor",
  "a pull request watch beside a task that needs a person",
  "a pull request watch on a stopped thread",
  "delegated tasks and a pull request watch",
  "three pull request watches",
  "a monitor with a lookalike watch id",
  "delegated tasks on a stopped thread",
  "a resumed thread after a Stop",
  "a retried run whose Stop T3 cancelled",
  "a run in progress",
  "a run stopped after it finished",
  "a stopped run",
  "a stopped run with a queued run",
  "a stopped run with its queued run cancelled",
  "an approval",
  "an awaited command",
  "an awaited monitor",
  "an awaited monitor and command",
  "an awaited monitor and provider task",
  "an awaited monitor during an approval",
  "an awaited monitor on a stopped thread",
  "an awaited monitor that needs a person",
  "another thread's Stop",
  "delegated tasks and a dev server",
  "delegated tasks and an awaited command",
  "delegated tasks and an awaited monitor",
  "nothing but the quiet window",
]);

const released = new Set<typeof Held.Type>([
  "a monitor with a lookalike watch id",
  "a pull request watch",
  "a pull request watch and an awaited monitor",
  "delegated tasks and a pull request watch",
  "three pull request watches",
  "a resumed thread after a Stop",
  "a retried run whose Stop T3 cancelled",
  "an awaited monitor",
  "another thread's Stop",
  "delegated tasks and a dev server",
  "delegated tasks and an awaited monitor",
  "nothing but the quiet window",
]);

const stoppedWork = new Set<typeof Held.Type>([
  "a run stopped after it finished",
  "a stopped run",
  "a stopped run with a queued run",
  "a stopped run with its queued run cancelled",
  "an awaited monitor on a stopped thread",
  "a pull request watch on a stopped thread",
  "delegated tasks on a stopped thread",
]);

const awaitedMonitor = [{ awaited: true, kind: "monitor" }] as const;

const watchTask = {
  awaited: true,
  kind: "monitor",
  taskId: "pull-request-watch:1",
} as const;

const lookalikeWatch = {
  ...watchTask,
  taskId: `monitor:${watchTask.taskId}`,
};

const heldTasks = new Map<typeof Held.Type, typeof none>([
  ["a pull request watch", [watchTask]],
  [
    "a pull request watch and an awaited command",
    [watchTask, ...background["awaited command"]],
  ],
  [
    "a pull request watch and an awaited monitor",
    [watchTask, ...awaitedMonitor],
  ],
  [
    "a pull request watch beside a task that needs a person",
    [watchTask, { kind: "monitor" }],
  ],
  ["a pull request watch on a stopped thread", [watchTask]],
  [
    "delegated tasks and a pull request watch",
    [watchTask, { kind: "subagent" }],
  ],
  ["three pull request watches", [watchTask, watchTask, watchTask]],
  ["a monitor with a lookalike watch id", [lookalikeWatch]],
  ["delegated tasks on a stopped thread", [{ kind: "subagent" }]],
  ["an awaited command", background["awaited command"]],
  ["an awaited monitor", awaitedMonitor],
  [
    "an awaited monitor and command",
    [...awaitedMonitor, ...background["awaited command"]],
  ],
  [
    "an awaited monitor and provider task",
    [...awaitedMonitor, ...background["provider task"]],
  ],
  ["an awaited monitor during an approval", awaitedMonitor],
  ["an awaited monitor on a stopped thread", awaitedMonitor],
  ["an awaited monitor that needs a person", awaitedMonitor],
  [
    "delegated tasks and a dev server",
    background["delegated task plus dev server"],
  ],
  [
    "delegated tasks and an awaited command",
    background["delegated task plus awaited command"],
  ],
  [
    "delegated tasks and an awaited monitor",
    background["delegated task plus awaited monitor"],
  ],
]);

const stopRun = (
  db: DatabaseSync,
  target: { readonly run: string; readonly thread: string },
  status = "completed"
) => {
  db.prepare(
    "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'run_interrupt_request', ?, '{}', ?)"
  ).run(target.thread, status, target.run);
};

const heldFixture = (work: typeof Held.Type) =>
  sendFixture((db) => {
    db.exec(
      "UPDATE orchestration_v2_projection_runs SET completed_at = '1969-12-31T23:59:00.000Z'"
    );

    const tasks = (heldTasks.get(work) ?? none)
      .filter((task) => task !== watchTask)
      .map((task) =>
        work.endsWith("needs a person")
          ? { ...task, needsUserAction: true }
          : task
      );

    if (work.includes("pull request watch")) {
      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET payload_json = ?"
      ).run(
        JSON.stringify({ pullRequests: [{ watch: { checksPending: true } }] })
      );
    }

    db.prepare(
      "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)"
    ).run(thread, JSON.stringify({ pendingBackgroundTasks: tasks }));

    if (work.endsWith("an approval")) {
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'pending', 'command')"
      ).run(thread);
    }

    if (work === "a run in progress") {
      db.exec(
        "UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL"
      );
    }

    if (stoppedWork.has(work) || work === "a resumed thread after a Stop") {
      stopRun(db, { run: "settled", thread });
    }

    if (work === "a retried run whose Stop T3 cancelled") {
      stopRun(db, { run: "settled", thread }, "cancelled");
    }

    if (work === "another thread's Stop") {
      db.exec(
        `INSERT INTO orchestration_v2_projection_runs VALUES ('other', 'other-run', 1, 'interrupted', '${date}', '{}')`
      );
      stopRun(db, { run: "other-run", thread: "other" });
    }

    if (work.startsWith("a stopped run")) {
      db.exec(
        "UPDATE orchestration_v2_projection_runs SET status = 'interrupted'"
      );
    }

    const later = db.prepare(
      `INSERT INTO orchestration_v2_projection_runs VALUES (?, 'later', 2, ?, '1969-12-31T23:59:30.000Z', '{"startedAt":"1969-12-31T23:59:10.000Z"}')`
    );

    if (work === "a stopped run with a queued run") {
      later.run(thread, "queued");
    }

    if (work === "a stopped run with its queued run cancelled") {
      later.run(thread, "cancelled");
    }

    if (work === "a resumed thread after a Stop") {
      later.run(thread, "completed");
    }
  });

it.effect.each(Held.literals)(
  "past the maximum hold, ordinary mail behind %s goes only when T3 is idle, unasked and not stopped",
  (work) =>
    Effect.gen(function* maximumHoldGate() {
      const base = yield* heldFixture(work);
      const adapter = t3("fake-t3", base);
      const { actual, add, loop, state } = yield* modelRig();
      state.check = adapter.check;
      state.send = adapter.send;
      state.wake = "on";
      state.quietMinutes = 240;

      const fake = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("Unexpected T3 command");
          }

          return command.args[1] === "show"
            ? waitingShow(heldTasks.get(work) ?? none)
            : fakeExit(
                0,
                JSON.stringify({
                  delivery: "started",
                  runId: "new",
                  threadId: thread,
                })
              );
        })
      );

      yield* Effect.forkScoped(
        loop.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake)
        )
      );
      yield* tick;
      yield* add(1);
      yield* TestClock.adjust("29 minutes");
      expect(actual.attempts).toBe(0);
      yield* TestClock.adjust("75 seconds");
      expect(actual.acked).toEqual(released.has(work) ? [1] : []);
      yield* TestClock.adjust("6 hours");
      expect(actual.attempts).toBe(released.has(work) ? 1 : 0);

      const stranded = actual.notices.filter((notice) =>
        notice.includes("stranded")
      );

      expect(stranded).toHaveLength(released.has(work) ? 0 : 1);

      if (stoppedWork.has(work)) {
        expect(stranded[0]).toContain("thread stopped in T3");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const inProjection = (base: string, change: (db: DatabaseSync) => void) => {
  const db = new DatabaseSync(`${base}/userdata/statev2.sqlite`);

  try {
    change(db);
  } finally {
    db.close();
  }
};

const heldRig = Effect.fn("Test.heldRig")(function* heldRig(
  work: typeof Held.Type
) {
  const base = yield* heldFixture(work);
  const adapter = t3("fake-t3", base);
  const sends: string[] = [];
  const latest = { run: "settled" };

  const rig = yield* modelRig(record, (id) => Effect.succeed(id === "our-ask"));

  rig.state.check = adapter.check;
  rig.state.send = adapter.send;
  rig.state.wake = "on";
  rig.state.urgentSenders = ["vip"];

  const fake = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (!ChildProcess.isStandardCommand(command)) {
        throw new Error("Unexpected T3 command");
      }

      if (command.args[1] === "show") {
        return waitingShow(heldTasks.get(work) ?? none, latest.run);
      }

      sends.push("send");

      return fakeExit(
        0,
        JSON.stringify({ delivery: "started", runId: "new", threadId: thread })
      );
    })
  );

  return {
    ...rig,
    adapter,
    base,
    latest,
    loop: rig.loop.pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake)
    ),
    sends,
  };
});

const lateFaults = {
  "a Stop": {
    clear: () => {},
    plant: (db: DatabaseSync) => {
      stopRun(db, { run: "settled", thread });
    },
  },
  "an unreadable Stop check": {
    clear: (db: DatabaseSync) => {
      db.exec(
        "ALTER TABLE orchestration_v2_projection_turn_items RENAME COLUMN hidden TO run_id"
      );
    },
    plant: (db: DatabaseSync) => {
      db.exec(
        "ALTER TABLE orchestration_v2_projection_turn_items RENAME COLUMN run_id TO hidden"
      );
    },
  },
} as const;

it.effect.each([
  ["a Stop", "ordinary mail", "delegated tasks and a dev server"],
  ["a Stop", "ordinary mail", "an awaited monitor"],
  ["a Stop", "an ask reply", "an awaited monitor"],
  ["a Stop", "an ask reply", "a pull request watch"],
  [
    "an unreadable Stop check",
    "ordinary mail",
    "delegated tasks and a dev server",
  ],
  ["an unreadable Stop check", "an ask reply", "an awaited monitor"],
  ["an unreadable Stop check", "an ask reply", "a pull request watch"],
] as const)(
  "%s just before the send holds %s behind %s without costing a wake or delaying the next turn",
  ([fault, kind, work]) =>
    Effect.gen(function* lateFault() {
      const { actual, adapter, add, base, loop, receipts, sends, state } =
        yield* heldRig(work);

      let planted = false;

      state.send = (target, text, proof) =>
        Effect.suspend(() => {
          if (!planted) {
            planted = true;
            inProjection(base, lateFaults[fault].plant);
          }

          return adapter.send(target, text, proof);
        });
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(
        1,
        "peer",
        "verified",
        kind === "an ask reply" ? { replyTo: "our-ask" } : {}
      );
      const atOnce = work === "a pull request watch";
      yield* TestClock.adjust("1 minute");
      expect(planted).toBe(atOnce);
      yield* TestClock.adjust(atOnce ? 0 : "30 minutes");
      expect(planted).toBe(true);
      expect(sends).toEqual([]);
      expect(yield* receipts.uncertain(record.name)).toBeNull();
      const now = yield* Clock.currentTimeMillis;
      expect(yield* receipts.state(record.name, now)).toEqual({
        deadline: 0,
        recent: 0,
        uncertain: false,
      });
      inProjection(base, lateFaults[fault].clear);
      yield* add(2, "vip");
      yield* tick;
      expect(sends).toEqual(["send"]);
      expect(actual.acked.toSorted((left, right) => left - right)).toEqual([
        1, 2,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  ["an ask reply", "an awaited monitor"],
  ["an ask reply", "a pull request watch and an awaited monitor"],
  ["an ask reply", "a monitor with a lookalike watch id"],
  ["an ask reply", "an awaited monitor on a stopped thread"],
  ["an ask reply", "an awaited monitor that needs a person"],
  ["an ask reply", "a pull request watch and an awaited command"],
  ["an ask reply", "a pull request watch beside a task that needs a person"],
  ["an ask reply", "a pull request watch on a stopped thread"],
  ["ordinary mail", "an awaited monitor"],
] as const)(
  "%s past the maximum hold behind %s takes younger mail with it, or stays held where ordinary mail does",
  ([oldest, work]) =>
    Effect.gen(function* oldestStarts() {
      const { actual, add, loop } = yield* heldRig(work);
      const reply = { replyTo: "our-ask" };
      const replyFirst = oldest === "an ask reply";
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "peer", "verified", replyFirst ? reply : {});
      yield* TestClock.adjust("20 minutes");
      yield* add(2, "peer", "verified", replyFirst ? {} : reply);
      yield* TestClock.adjust("9 minutes");
      expect(actual.attempts).toBe(0);
      yield* TestClock.adjust("2 minutes");
      const batch = replyFirst ? [1, 2] : [2, 1];
      expect(actual.acked).toEqual(released.has(work) ? batch : []);
      yield* TestClock.adjust("2 hours");
      expect(actual.attempts).toBe(released.has(work) ? 1 : 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  "a pull request watch",
  "three pull request watches",
  "delegated tasks and a pull request watch",
  "delegated tasks on a stopped thread",
] as const)(
  "an ask reply behind only %s goes at once with the held mail, while ordinary mail alone waits",
  (work) =>
    Effect.gen(function* replyAtOnce() {
      const { actual, add, loop } = yield* heldRig(work);
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1);
      yield* TestClock.adjust("10 minutes");
      expect(actual.attempts).toBe(0);
      yield* add(2, "peer", "verified", { replyTo: "our-ask" });
      yield* tick;
      expect(actual.acked).toEqual([2, 1]);
      expect(actual.notices).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a reply refused for a stale T3 view is not blamed on the pull request watch",
  () =>
    Effect.gen(function* staleView() {
      const { actual, add, latest, loop } = yield* heldRig(
        "a pull request watch"
      );

      latest.run = "another-run";
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "peer", "verified", { replyTo: "our-ask" });
      yield* TestClock.adjust("3 minutes");
      expect(actual.attempts).toBe(0);
      expect(actual.notices).toHaveLength(1);
      expect(actual.notices[0]).toContain(
        "quiet window or projection mismatch"
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  [
    "an ask reply",
    "an awaited monitor that needs a person",
    "waiting on a person",
    2,
  ],
  [
    "an ask reply",
    "an awaited monitor on a stopped thread",
    "thread stopped in T3",
    2,
  ],
  [
    "ordinary mail",
    "an awaited monitor that needs a person",
    "waiting on a person",
    17,
  ],
] as const)(
  "%s behind %s is reported as %s after %s minutes, not at the maximum hold",
  ([kind, work, label, minutes]) =>
    Effect.gen(function* realReason() {
      const { actual, add, loop } = yield* heldRig(work);
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(
        1,
        "peer",
        "verified",
        kind === "an ask reply" ? { replyTo: "our-ask" } : {}
      );
      yield* TestClock.adjust(`${minutes - 1} minutes`);
      expect(actual.notices).toEqual([]);
      yield* TestClock.adjust("2 minutes");
      expect(actual.notices).toHaveLength(1);
      expect(actual.notices[0]).toContain(`beyond deadline: ${label}; 1`);
      expect(actual.attempts).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const spendHalfCap = Effect.fn("Test.spendHalfCap")(function* spendHalfCap({
  add,
  base,
  latest,
}: Pick<
  Effect.Success<ReturnType<typeof heldRig>>,
  "add" | "base" | "latest"
>) {
  for (const id of [1, 2]) {
    yield* add(id, "vip");
    yield* TestClock.adjust("2 minutes");

    latest.run = `settled-${id}`;

    inProjection(base, (db) => {
      db.prepare("UPDATE orchestration_v2_projection_runs SET run_id = ?").run(
        latest.run
      );
    });
  }
});

it.effect.each([
  ["an awaited monitor", "waits for"],
  ["a pull request watch", "does not need"],
] as const)(
  "with half the hourly cap spent, an ask reply behind %s %s the half kept for senders who never wait",
  ([work, needs]) =>
    Effect.gen(function* replyReserve() {
      const rig = yield* heldRig(work);
      yield* Effect.forkScoped(rig.loop);
      yield* tick;
      yield* spendHalfCap(rig);
      yield* rig.add(3, "peer", "verified", { replyTo: "our-ask" });
      yield* TestClock.adjust("50 minutes");
      expect(rig.actual.acked).toEqual(
        needs === "waits for" ? [1, 2] : [1, 2, 3]
      );
      yield* TestClock.adjust("10 minutes");
      expect(rig.actual.acked).toEqual([1, 2, 3]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  ["delegated tasks and a dev server", "waiting on delegated tasks", 32],
  ["an awaited monitor", "waiting on a monitor", 32],
  ["a pull request watch", "waiting on a pull request watch", 32],
  ["three pull request watches", "waiting on 3 pull request watches", 32],
  ["a pull request watch and an awaited monitor", "waiting on a monitor", 32],
  ["an awaited command", "waiting on an awaited command", 17],
  [
    "a pull request watch and an awaited command",
    "waiting on an awaited command",
    17,
  ],
  [
    "an awaited monitor and provider task",
    "waiting on provider background work",
    17,
  ],
] as const)(
  "mail held behind %s across a relay restart is reported once as %s, %s minutes after it arrived",
  ([work, label, minutes]) =>
    Effect.gen(function* namedHold() {
      const rig = yield* heldRig(work);
      const reader = yield* Effect.forkScoped(rig.loop);
      yield* tick;
      yield* spendHalfCap(rig);
      yield* rig.add(3);

      yield* TestClock.adjust(`${minutes - 6} minutes`);
      yield* Fiber.interrupt(reader);
      yield* Effect.forkScoped(rig.loop);
      yield* tick;
      yield* rig.add(3);
      yield* TestClock.adjust("4 minutes");
      expect(rig.actual.notices).toEqual([]);
      yield* TestClock.adjust("2 minutes");
      expect(rig.actual.notices).toHaveLength(1);
      expect(rig.actual.notices[0]).toContain(`beyond deadline: ${label}; 1`);
      yield* TestClock.adjust("5 minutes");
      expect(rig.actual.notices).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each(["", "x"])(
  "large mail never makes a batch T3 refuses: priority goes first and a single oversized message is cut with a way to read it (offset '%s')",
  (offset) =>
    Effect.gen(function* largeMail() {
      const { actual, add, loop, receipts, state } = yield* modelRig();
      state.ready = true;
      state.wake = "on";
      state.quietSince = 0;
      state.urgentSenders = ["vip"];
      yield* Effect.forkScoped(loop.pipe(Random.withSeed("large mail")));
      yield* tick;
      yield* add(1, "sender", "verified", { bulk: "x".repeat(62_000) });
      yield* add(2, "sender", "verified", { bulk: "x".repeat(62_000) });
      yield* add(3, "sender", "verified", {
        bulk: `${offset}${"\u{1F400}".repeat(65_000)}`,
      });
      yield* add(4, "vip");
      yield* tick;
      expect(actual.sent).toEqual([[4, 1]]);

      for (const id of [5, 6]) {
        yield* TestClock.adjust("2 minutes");
        state.settle = `settled-${id}`;
        yield* add(id, "vip");
        yield* tick;
      }

      expect(actual.sent).toEqual([[4, 1], [5, 2], [6]]);
      state.settle = "quiet";
      state.quietSince = -86_400_000;
      yield* TestClock.adjust("61 minutes");
      expect(actual.sent.at(-1)).toEqual([3]);
      expect(actual.texts.at(-1)).toContain("ratking read mail-3");
      expect(actual.texts.at(-1)).not.toMatch(/\p{Surrogate}/u);
      expect(yield* receipts.uncertain(record.name)).toBeNull();
      expect(actual.acked).toEqual([4, 1, 5, 2, 6, 3]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect("stranded mail is reported even while every pass fails", () =>
  Effect.gen(function* failingPass() {
    const { actual, add, loop, state } = yield* modelRig();
    state.ready = true;
    state.wake = "on";
    state.status = "fault";
    yield* Effect.forkScoped(loop);
    yield* tick;
    yield* add(1);
    yield* TestClock.adjust("2 hours");
    expect(actual.attempts).toBe(0);
    expect(
      actual.notices.filter((notice) => notice.includes("stranded"))
    ).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a backlog delivered in parts across a restart stays one stranded episode",
  () =>
    Effect.gen(function* partialBacklog() {
      const { actual, add, loop, state } = yield* modelRig();
      state.ready = true;
      state.wake = "on";
      state.status = "running";

      const alarms = () =>
        actual.notices.filter((notice) => notice.includes("stranded"));

      const ids = Array.from({ length: 40 }, (_, index) => index + 1);
      const reader = yield* Effect.forkScoped(loop);
      yield* tick;
      yield* Effect.forEach(ids, (id) => add(id), { discard: true });
      yield* TestClock.adjust("46 minutes");
      expect(alarms()).toHaveLength(1);
      state.status = "idle";
      yield* tick;
      expect(actual.sent).toEqual([ids.slice(0, 32)]);
      state.status = "running";
      state.settle = "second";
      yield* tick;
      yield* Fiber.interrupt(reader);
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* Effect.forEach(ids.slice(32), (id) => add(id), { discard: true });
      yield* TestClock.adjust("1 hour");
      expect(alarms()).toHaveLength(1);
      state.status = "idle";
      yield* tick;
      expect(actual.acked).toEqual(ids);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "maximum-hold turns leave half the hourly cap for priority mail, which then carries the held mail",
  () =>
    Effect.gen(function* reserve() {
      const { actual, add, loop, state } = yield* modelRig();
      state.ready = true;
      state.wake = "on";
      state.urgentSenders = ["vip"];
      state.quietMinutes = 240;
      state.quietSince = 0;
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(1, "vip");
      yield* TestClock.adjust("2 minutes");
      state.settle = "second";
      yield* add(2, "vip");
      yield* TestClock.adjust("2 minutes");
      state.settle = "third";
      yield* add(3);
      yield* TestClock.adjust("40 minutes");
      expect(actual.sent).toEqual([[1], [2]]);
      yield* add(4, "vip");
      yield* tick;
      expect(actual.sent).toEqual([[1], [2], [4, 3]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "mail stranded past the maximum hold tells the fleet desk once per episode, across restarts, until it is delivered",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }))
    ),
    Arbitrary.schema(Schema.Boolean),
  ],
  ([size, restart]) =>
    Effect.gen(function* stranded() {
      const { actual, add, loop, state } = yield* modelRig();
      state.ready = true;
      state.wake = "on";
      state.noticeDesk = "example/fleet-desk";
      state.threadDesk = "example/override";
      state.status = "running";
      state.urgentSenders = ["vip"];

      const alarms = () =>
        actual.routed.filter(({ summary }) => summary.includes("stranded"));

      let reader = yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(90, "sender", "verified", { cc: true });
      yield* add(91, "vip");
      yield* TestClock.adjust("2 hours");
      expect(alarms()).toEqual([]);
      state.status = "idle";
      yield* tick;
      expect(actual.sent).toEqual([[91, 90]]);

      for (const episode of [1, 2]) {
        state.settle = `episode-${episode}`;
        state.status = "running";
        const ids = Array.from({ length: size }, (_, i) => episode * 10 + i);

        const deliver = Effect.forEach(ids, (id) => add(id), {
          discard: true,
        });

        yield* deliver;
        yield* TestClock.adjust("44 minutes");
        expect(alarms()).toHaveLength(episode - 1);
        yield* TestClock.adjust("75 seconds");
        expect(alarms()).toHaveLength(episode);
        expect(alarms().at(-1)?.desk).toBe(state.noticeDesk);
        expect(alarms().at(-1)?.summary).toContain(
          `stranded: ${size} held, oldest 45 min; the turn has been running`
        );

        if (restart) {
          yield* Fiber.interrupt(reader);
          reader = yield* Effect.forkScoped(loop);
          yield* tick;
          yield* deliver;
        }

        yield* add(episode * 10 + 9);
        yield* TestClock.adjust("3 hours");
        expect(alarms()).toHaveLength(episode);
        state.status = "idle";
        yield* tick;
        expect(actual.sent.at(-1)).toEqual([...ids, episode * 10 + 9]);
      }

      state.settle = "outage";
      state.status = "running";
      yield* add(50);
      yield* TestClock.adjust("40 minutes");
      yield* Fiber.interrupt(reader);
      yield* TestClock.adjust("1 hour");
      state.status = "idle";
      yield* Effect.forkScoped(loop);
      yield* tick;
      yield* add(50);
      yield* tick;
      expect(actual.sent.at(-1)).toEqual([50]);
      expect(alarms()).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);

it.effect.each(["question", "stored"])(
  "a late %s cannot settle an urgent wake during delegation",
  (mode) =>
    Effect.gen(function* lateChange() {
      const base = yield* sendFixture(delegatedFixture);
      const adapter = t3("fake-t3", base);

      const fake = ChildProcessSpawner.make(() =>
        Effect.succeed(waitingShow([{ kind: "subagent" }]))
      );

      const proof = yield* adapter
        .check(thread, 0, {
          hold: () => Effect.void,
          prioritySender: false,
          seat: record.name,
          urgent: true,
        })
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake)
        );

      expect(proof).not.toBeNull();

      if (proof === null) {
        return;
      }

      if (mode === "question") {
        const db = new DatabaseSync(`${base}/userdata/statev2.sqlite`);

        try {
          db.prepare(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'pending', 'user_input')"
          ).run(thread);
        } finally {
          db.close();
        }
      }

      const send = ChildProcessSpawner.make(() =>
        Effect.succeed(
          fakeExit(
            0,
            JSON.stringify({
              delivery: "stored",
              messageId: "context",
              threadId: thread,
              wake: "next",
            })
          )
        )
      );

      const result = yield* adapter
        .send(thread, "urgent", proof)
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, send),
          Effect.result
        );

      if (mode === "question") {
        expect(Result.getOrThrow(result)).toBeNull();
      } else {
        expect(Result.isFailure(result)).toBe(true);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  "captured-swap",
  "settings-prefix",
  "unrelated",
  "trailing-error",
  "receipt-prefix",
  "stdout",
  "wrong-base",
  "wrong-exit",
])("T3 send during %s retries only a definite discovery failure", (mode) =>
  Effect.gen(function* swap() {
    const base = yield* sendFixture();

    const directory = mode === "wrong-base" ? `${base}/other` : base;

    const captured = {
      code: 1,
      stderr: `No running T3 Code server uses ${directory}. Start T3 Code, then retry.\n`,
      stdout: "",
    };

    const accepted = JSON.stringify({
      delivery: "started",
      runId: "new",
      threadId: thread,
    });

    const stderr = new Map([
      ["unrelated", "unrelated\n"],
      [
        "settings-prefix",
        `{\n  organization: 'Example', lockedSettings: []\n}\n${captured.stderr}\n`,
      ],
      ["trailing-error", `${captured.stderr}other failure\n`],
      ["receipt-prefix", `${accepted}\n${captured.stderr}`],
    ]);

    let ready = false;

    const fake = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        const failure = mode === "wrong-exit" ? 17 : captured.code;
        const output = mode === "stdout" ? accepted : captured.stdout;

        return ready
          ? fakeExit(0, accepted)
          : fakeExit(failure, output, stderr.get(mode) ?? captured.stderr);
      })
    );

    const { actual, add, loop, receipts, state } = yield* modelRig();
    state.send = t3("fake-t3", base).send;
    state.ready = true;
    state.wake = "on";
    const logs: string[] = [];
    yield* Effect.forkScoped(
      loop.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake),
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => logs.push(String(message))),
          ])
        )
      )
    );
    yield* tick;
    yield* add(1);
    yield* TestClock.adjust("90 seconds");
    expect(actual.acked).toEqual([]);
    const unresolved = yield* receipts.uncertain(record.name);

    if (mode !== "captured-swap" && mode !== "settings-prefix") {
      expect(unresolved).not.toBeNull();
      expect(actual.attempts).toBe(1);
      expect(actual.notices.join("\n")).toContain("acceptance uncertain");

      return;
    }

    expect(unresolved).toBeNull();
    expect(actual.attempts).toBe(3);
    expect(actual.notices).toEqual([]);
    expect(
      logs.filter((line) => line.includes("No running T3 Code server"))
    ).toHaveLength(1);
    ready = true;
    yield* TestClock.adjust("45 seconds");
    expect(actual.attempts).toBe(4);
    expect(actual.acked).toEqual([1]);
    expect(yield* receipts.seen(record.name, "mail-1")).toBe("accepted");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "models show failure, exponential exit-2 backoff and the hourly cap",
  [Arbitrary.schema(count)],
  ([size]) =>
    Effect.gen(function* capModel() {
      const { actual, add, loop, state } = yield* modelRig();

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
  "starts a reader for every seat and stops it when enrollment disappears",
  [Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 1 }))],
  ([suffix]) =>
    Effect.gen(function* discoveryModel() {
      const fibers = yield* FiberMap.make<string>();

      const otherThread = `thread:delegated-task:command%3Amcp%3A${suffix}`;

      const seats = [
        { record, thread },
        { record, thread: otherThread },
      ];

      const launch = launchNever;

      yield* discover({ fibers, launch, seats });
      expect(yield* FiberMap.has(fibers, thread)).toBe(true);
      expect(yield* FiberMap.has(fibers, otherThread)).toBe(true);
      yield* discover({ fibers, launch, seats: [] });
      expect(yield* FiberMap.has(fibers, thread)).toBe(false);
      expect(yield* FiberMap.has(fibers, otherThread)).toBe(false);
    }).pipe(Effect.scoped)
);
