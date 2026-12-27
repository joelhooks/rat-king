import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import type { HeldDelivery, Peeked } from "@rat-king/ratking-client/ratking";
import { Enrollment, ThreadId } from "@rat-king/ratking-client/t3-enrollment";
import {
  Arbitrary,
  Clock,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { boundedStatus, checkAnswer, statusExit } from "../src/ask-status.ts";
import { judge, listedSender } from "../src/t3-attend.ts";
import { journal } from "../src/t3-journal.ts";
import { relaySeat } from "../src/t3-relay.ts";
import { mailRow } from "../src/t3-view.ts";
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

const OWN_ROOT = "own-root";

const Spec = Schema.Struct({
  digest: Schema.Boolean,
  kind: Schema.Literals(["message", "ask", "reply", "data"]),
  own: Schema.Boolean,
  quiet: Schema.Boolean,
  role: Schema.Literals(["to", "cc"]),
  sender: Schema.Literals(["peer", "phone", "operator"]),
});

type SpecValue = typeof Spec.Type;

const ordinary: SpecValue = {
  digest: false,
  kind: "message",
  own: false,
  quiet: false,
  role: "to",
  sender: "peer",
};

const nowFor = (spec: SpecValue) =>
  spec.kind === "ask" ||
  (spec.kind !== "data" && spec.role === "to" && !spec.quiet);

const urgentFor = (spec: SpecValue) =>
  nowFor(spec) &&
  (spec.sender === "phone" || spec.own) &&
  spec.role === "to" &&
  !spec.quiet;

const laterFor = (spec: SpecValue) =>
  !nowFor(spec) && spec.digest && (spec.role === "cc" || spec.quiet);

const mail = (id: number, spec: SpecValue, digestMinutes = 30): Peeked => {
  const received = {
    body: `body-${id}`,
    cc: spec.role === "cc",
    copy: spec.role === "cc",
    did: `did:example:${spec.sender}`,
    from: spec.sender,
    id: `mail-${id}`,
    kind: spec.kind,
    label: Option.none(),
    quiet: spec.quiet,
    replyTo: Option.none(),
    summary: Option.some(`summary ${id}`),
    verified: true,
  };

  if (spec.own) {
    Object.assign(received, { thread: OWN_ROOT });
  }

  if (spec.digest) {
    Object.assign(received, { digestMinutes });
  }

  return {
    encrypted: false,
    received,
    redelivered: false,
    seq: id,
    state: "accepted",
  };
};

interface Rig {
  quietSince: number;
  quietMinutes: number;
  turnsSettle: boolean;
  readonly sent: number[][];
  readonly sentAt: number[];
  readonly acked: number[];
}

const rig = Effect.fn("Test.attendRig")(function* makeRig(
  quietMinutes: number
) {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(":memory:")),
    (opened) =>
      Effect.sync(() => {
        opened.close();
      })
  );

  const receipts = journal(db);

  yield* receipts.init;

  const state: Rig = {
    acked: [],
    quietMinutes,
    quietSince: -86_400_000,
    sent: [],
    sentAt: [],
    turnsSettle: false,
  };

  let deliver: HeldDelivery | undefined;

  let ready = Effect.void;

  const addPeeked = (peeked: Peeked) =>
    Effect.gen(function* addMail() {
      if (deliver === undefined) {
        return yield* new RelayFault({ reason: "Model reader not started" });
      }

      yield* deliver(
        peeked,
        Effect.gen(function* ackMail() {
          const disposition = yield* receipts
            .seen(record.name, peeked.received.id)
            .pipe(Effect.orDie);

          expect(disposition).not.toBeNull();
          state.acked.push(peeked.seq);
        })
      );

      return yield* ready;
    });

  const add = (id: number, spec: SpecValue, digestMinutes?: number) =>
    addPeeked(mail(id, spec, digestMinutes));

  const loop = relaySeat({
    adapter: {
      acceptedRun: () => Effect.succeed(null),
      check: (_thread, quietMs) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) =>
            now - state.quietSince >= quietMs
              ? {
                  activeRunId: null,
                  checkedAt: now,
                  pendingRequestCount: 0,
                  projectionSchema: 120,
                  quietMs,
                  quietSince: state.quietSince,
                  settledRun: `settled-${state.sent.length}`,
                  status: "completed",
                }
              : null
          )
        ),
      hookSession: () => Effect.succeed(null),
      mailSeen: () => Effect.succeed(new Map()),
      openRequests: () => Effect.succeed([]),
      printedBy: () => Effect.succeed(new Set<string>()),
      projection: () =>
        Effect.succeed({
          archived_at: null,
          completed_at: date,
          created_at: date,
          deleted_at: null,
          run_id: "settled",
          updated_at: date,
        }),
      readBy: () => Effect.succeed(null),
      runningSince: () => Effect.succeed(null),
      save: () => Effect.succeed("blocked"),
      savedMessage: () => Effect.succeed(null),
      saves: Effect.succeed(false),
      send: (_thread, text) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            state.sent.push(
              [...text.matchAll(/"id":"mail-(?<id>\d+)"/gu)].map((match) =>
                Number(match.groups?.id)
              )
            );
            state.sentAt.push(now);

            if (state.turnsSettle) {
              state.quietSince = now;
            }

            return {
              delivery: "queued" as const,
              messageId: `message-${state.sent.length}`,
              runId: `run-${state.sent.length}`,
              threadId: thread,
            };
          })
        ),
      sideTask: () => Effect.succeed(false),
      tookAsAnswer: () => Effect.succeed(false),
      trace: () => Effect.succeed("none" as const),
    },
    follow: (handler, options) =>
      Effect.sync(() => {
        deliver = handler;
        ({ ready } = options);
      }).pipe(Effect.andThen(Effect.never)),
    gone: Effect.void,
    hints: {
      leave: () => Effect.void,
      remove: () => Effect.void,
      state: () => Effect.succeed("gone"),
    },
    readConfig: Effect.sync(() => ({
      personSenders: ["phone"],
      quietMinutes: state.quietMinutes,
      wakesPerHour: 60,
    })),
    receipts,
    record,
    replies: Effect.succeed([]),
    sendNotice: () => Effect.succeed(true),
    sentBySelf: (id) => Effect.succeed(id === OWN_ROOT),
    thread,
  });

  yield* Effect.forkScoped(loop);
  yield* TestClock.adjust("15 seconds");

  return { add, addPeeked, receipts, state };
});

const tick = TestClock.adjust("15 seconds");

const expected = (specs: readonly SpecValue[], idle: boolean) => {
  const ids = specs.map((spec, index) => ({ id: index + 1, spec }));

  const urgent = ids.filter(({ spec }) => urgentFor(spec));

  const wake = ids.filter(({ spec }) => nowFor(spec) && !urgentFor(spec));

  const ride = ids.filter(({ spec }) => !nowFor(spec) && !laterFor(spec));

  const starts = urgent.length > 0 || (idle && wake.length > 0);

  return starts ? [[...urgent, ...wake, ...ride].map(({ id }) => id)] : [];
};

const Batch = Schema.Array(Spec).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(12)
);

it.effect.prop(
  "only Now mail starts a turn; a listed person and own-thread replies skip the idle wait and carry waiting mail; Next rides and Later stays held",
  [Arbitrary.schema(Batch), Arbitrary.schema(Schema.Boolean)],
  ([specs, idle]) =>
    Effect.gen(function* mixedBatch() {
      const { add, state } = yield* rig(15);

      state.quietSince = idle ? -86_400_000 : yield* Clock.currentTimeMillis;

      yield* Effect.forEach(specs, (spec, index) => add(index + 1, spec), {
        discard: true,
      });
      yield* tick;

      const want = expected(specs, idle);

      expect(state.sent).toEqual(want);
      expect(state.acked).toEqual(want.flat());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 120 } }
);

it.effect.prop(
  "passive mail never starts a turn at any age, and rides the first wake Now mail starts",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 }))
    ),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 96, minimum: 1 }))
    ),
  ],
  ([quietMinutes, hours]) =>
    Effect.gen(function* passiveForever() {
      const forms: readonly SpecValue[] = [
        { ...ordinary, role: "cc" },
        { ...ordinary, quiet: true },
        { ...ordinary, kind: "data" },
        { ...ordinary, digest: true, role: "cc" },
      ];

      for (const age of [0, hours, 96]) {
        const ageMs = age * 3_600_000;

        yield* TestClock.adjust(ageMs);

        for (const form of forms) {
          yield* Effect.gen(function* replayAgedMail() {
            const { add, addPeeked, receipts, state } =
              yield* rig(quietMinutes);

            const seenAt = (yield* Clock.currentTimeMillis) - ageMs;
            const passive = mail(1, form, 1);
            const { received, seq } = passive;

            const row = mailRow(
              received,
              seq,
              judge(received, seenAt),
              record.name
            );

            yield* receipts.observe(record.name, row, seenAt);
            yield* addPeeked(passive);
            yield* TestClock.adjust("1 minute");
            expect(state.sent).toEqual([]);
            expect(state.acked).toEqual([]);

            yield* add(2, ordinary);
            yield* tick;
            expect(state.sent).toEqual([[2, 1]]);
            expect(state.acked).toEqual([2, 1]);
          }).pipe(Effect.scoped);
        }
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a digest holds its mail past wakes until the window expires, never flushes a turn by itself, then rides the next wake",
  [
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 50, minimum: 2 }))
    ),
    Arbitrary.schema(Schema.Literals(["cc", "quiet"])),
  ],
  ([minutes, form]) =>
    Effect.gen(function* digestWindow() {
      const { add, state } = yield* rig(15);

      yield* add(
        1,
        {
          ...ordinary,
          digest: true,
          quiet: form === "quiet",
          role: form === "cc" ? "cc" : "to",
        },
        minutes
      );
      yield* tick;
      yield* add(2, ordinary);
      yield* tick;
      expect(state.sent).toEqual([[2]]);

      yield* TestClock.adjust(minutes * 60_000);
      expect(state.sent).toEqual([[2]]);

      yield* add(3, ordinary);
      yield* tick;
      expect(state.sent).toEqual([[2], [3, 1]]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 20 } }
);

it.effect(
  "regression from 516be0e: a quiet-only batch stays passive after the idle interval",
  () =>
    Effect.gen(function* quietOnly() {
      const { add, state } = yield* rig(15);

      yield* add(1, { ...ordinary, quiet: true });
      yield* add(2, { ...ordinary, quiet: true, sender: "phone" });
      yield* TestClock.adjust("16 minutes");

      expect(state.sent).toEqual([]);
      expect(state.acked).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "regression from 516be0e: an ordinary cc stays passive after the idle interval",
  () =>
    Effect.gen(function* ordinaryCc() {
      const { add, state } = yield* rig(15);

      yield* add(1, { ...ordinary, role: "cc" });
      yield* TestClock.adjust("16 minutes");

      expect(state.sent).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "regression from 516be0e: a quiet reply in a thread the seat started never skips the idle wait or wakes",
  () =>
    Effect.gen(function* quietOwnReply() {
      const { add, state } = yield* rig(15);

      state.quietSince = yield* Clock.currentTimeMillis;

      yield* add(1, { ...ordinary, kind: "reply", own: true, quiet: true });
      yield* tick;
      expect(state.sent).toEqual([]);

      yield* TestClock.adjust("16 minutes");
      expect(state.sent).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a refused sender is dismissed at the boundary: acked, journalled as Never, never quoted",
  () =>
    Effect.gen(function* refused() {
      const { addPeeked, receipts, state } = yield* rig(15);

      const spam = mail(1, ordinary);

      Object.assign(spam.received, {
        levers: {
          enabled: true,
          prefs: { allow: [], forward: [], mute: [], refuse: ["peer"] },
        },
      });

      yield* addPeeked(spam);
      yield* tick;

      expect(state.sent).toEqual([]);
      expect(state.acked).toEqual([1]);
      expect(yield* receipts.seen(record.name, "mail-1")).toBe("dismissed");
      expect(
        (yield* receipts.mail(record.name)).map(({ verdict }) => verdict)
      ).toEqual(["Never"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "ask-status follows signed direct answers through the relay, not acknowledgments, provider startup or output before a steer",
  [Arbitrary.schema(Schema.Boolean)],
  ([dropped]) =>
    Effect.gen(function* answerEvidence() {
      const { addPeeked, receipts } = yield* rig(0);
      const file = yield* (yield* FileSystem.FileSystem).makeTempFileScoped();

      const projection = yield* Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(file)),
        (db) =>
          Effect.sync(() => {
            db.close();
          })
      );

      projection.exec(`
        CREATE TABLE orchestration_v2_projection_messages(thread_id, message_id, role, run_id, created_at);
        CREATE TABLE orchestration_v2_projection_runs(thread_id, run_id, status);
        CREATE TABLE orchestration_v2_projection_run_attempts(thread_id, run_id, attempt_id, attempt_ordinal, payload_json);
        CREATE TABLE orchestration_v2_projection_provider_turns(thread_id, run_attempt_id, provider_turn_id, started_at, status, payload_json);
        CREATE TABLE orchestration_v2_projection_turn_items(thread_id, provider_turn_id, type, payload_json);
      `);

      const ask = {
        did: "did:example:peer",
        id: OWN_ROOT,
        sentAt: (yield* receipts.answers(
          record.name,
          OWN_ROOT,
          "did:example:peer"
        )).since,
      };

      const reply = (id: number) => {
        const item = mail(id, { ...ordinary, kind: "reply", own: true });
        Object.assign(item.received, { replyTo: Option.some(OWN_ROOT) });

        return item;
      };

      const check = (messages: readonly Peeked[] = [], sentAt = ask.sentAt) =>
        checkAnswer(
          receipts,
          { readPage: () => Effect.succeed({ messages, unreadable: [] }) },
          thread,
          record.name,
          file,
          { ...ask, sentAt }
        );

      expect(yield* check([], ask.sentAt - 1)).toBe("unknown");
      expect(yield* check()).toBe("open");
      const wrong = reply(1);
      Object.assign(wrong.received, { did: "did:example:other", quiet: true });
      yield* addPeeked(wrong);
      yield* tick;
      expect(yield* check([wrong])).toBe("open");

      for (const flags of [{ cc: true }, { copy: true }, { kind: "ask" }]) {
        const copy = reply(2);
        Object.assign(copy.received, flags);
        expect(yield* check([copy])).toBe("open");
      }

      const direct = reply(2);
      expect(yield* check([direct])).toBe("arrived");
      yield* addPeeked(direct);
      yield* tick;
      expect(yield* check()).toBe("arrived");

      const [entry] = (yield* receipts.answers(record.name, ask.id, ask.did))
        .replies;

      expect(entry).toMatchObject({
        mailId: "mail-2",
        messageId: "message-1",
        runId: "run-1",
      });
      const run = entry?.runId ?? "";
      projection
        .prepare(
          "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, 'user', ?, ?)"
        )
        .run(thread, entry?.messageId ?? "", run, date);
      projection
        .prepare(
          "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 'failed')"
        )
        .run(thread, run);
      projection
        .prepare(
          "INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, 'attempt', 1, '{}')"
        )
        .run(thread, run);
      projection
        .prepare(
          "INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, 'attempt', 'turn', ?, 'started', ?)"
        )
        .run(
          thread,
          date,
          JSON.stringify({ nativeTurnRef: "turn", promptDropped: dropped })
        );

      const output = projection.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'turn', 'assistant_message', ?)"
      );

      output.run(thread, JSON.stringify({ startedAt: "2025-12-31T23:59:59Z" }));
      output.run(
        "different-thread",
        JSON.stringify({ startedAt: "2026-01-01T00:00:01Z" })
      );
      expect(yield* check()).toBe("arrived");
      output.run(thread, JSON.stringify({ startedAt: "2026-01-01T00:00:01Z" }));
      expect(yield* check()).toBe(dropped ? "arrived" : "delivered");
      projection.exec(
        "DELETE FROM orchestration_v2_projection_turn_items; UPDATE orchestration_v2_projection_runs SET status = 'completed'"
      );
      expect(yield* check()).toBe(dropped ? "arrived" : "delivered");

      projection.exec(`
        UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{"promptDropped":true}';
        INSERT INTO orchestration_v2_projection_runs
          SELECT thread_id, 'retry', 'completed' FROM orchestration_v2_projection_runs;
        INSERT INTO orchestration_v2_projection_run_attempts
          SELECT thread_id, 'retry', 'retry-attempt', 1, '{}'
          FROM orchestration_v2_projection_run_attempts;
        INSERT INTO orchestration_v2_projection_provider_turns
          SELECT thread_id, 'retry-attempt', 'retry-turn', started_at, 'completed', '{}'
          FROM orchestration_v2_projection_provider_turns;
      `);
      expect(yield* check([direct])).toBe("arrived");
      projection.exec(
        "UPDATE orchestration_v2_projection_messages SET run_id = 'retry'"
      );
      expect(yield* check([direct])).toBe("delivered");

      const unavailable = (failure: Effect.Effect<never>) =>
        boundedStatus((noteEarlier) =>
          checkAnswer(
            receipts,
            { readPage: () => failure },
            thread,
            record.name,
            file,
            ask,
            noteEarlier
          )
        );

      const crash = Effect.die("mailbox failed");
      expect(yield* boundedStatus(() => crash)).toMatchObject({
        status: "unknown",
      });
      const after = yield* unavailable(crash);
      expect(after).toEqual({
        line: "An earlier answer reached this thread, but I couldn't check for a newer one. Read the mailbox before asking again.",
        status: "unknown",
      });
      const stalled = yield* unavailable(Effect.never).pipe(Effect.forkScoped);
      yield* TestClock.adjust("8 seconds");
      expect(yield* Fiber.join(stalled)).toEqual(after);

      const followup = reply(3);
      Object.assign(followup.received, { quiet: true });
      expect(yield* check([followup, direct])).toBe("arrived");
      yield* addPeeked(followup);
      yield* tick;
      expect(yield* check()).toBe("arrived");
      expect(yield* unavailable(crash)).toMatchObject({ status: "arrived" });

      yield* receipts.begin(
        record.name,
        {
          activeRunId: null,
          checkedAt: ask.sentAt,
          pendingRequestCount: 0,
          projectionSchema: 120,
          quietMs: 0,
          quietSince: 0,
          settledRun: "later",
          status: "completed",
        },
        [followup.received.id],
        "marker"
      );
      yield* receipts.finish(
        record.name,
        "later",
        { delivery: "stored", messageId: "saved", threadId: thread },
        ask.sentAt
      );
      projection
        .prepare(
          "INSERT INTO orchestration_v2_projection_messages VALUES (?, 'saved', 'user', NULL, ?)"
        )
        .run(thread, date);
      expect(yield* check()).toBe("arrived");
      projection
        .prepare(
          "UPDATE orchestration_v2_projection_run_attempts SET payload_json = ?"
        )
        .run(JSON.stringify({ contextMessageIds: ["saved"] }));
      expect(yield* check([direct, followup])).toBe("delivered");

      for (const [state, code] of [
        ["open", 10],
        ["arrived", 11],
        ["unknown", 12],
        ["delivered", 0],
      ] as const) {
        expect(statusExit(state, undefined, ask.sentAt)).toBe(code);
        expect(statusExit(state, ask.sentAt + 1, ask.sentAt)).not.toBe(0);
        expect(statusExit(state, ask.sentAt, ask.sentAt) === 0).toBe(
          state !== "delivered"
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);

const RECORDED = [
  { at: 0, senders: "pppppppppppppppppppppppppppppppp" },
  { at: 169_870, senders: "ppppppppppppppppp" },
  { at: 1_088_256, senders: "pspspppspspppppppsspspsppppppppp" },
];

it.effect(
  "replays the recorded 81-item Ratcode mix of fleet copies: no wake where the old relay woke three times, none a day later, then one Now wake carries the oldest copies",
  () =>
    Effect.gen(function* replay() {
      const { add, state } = yield* rig(15);

      state.turnsSettle = true;

      const start = yield* Clock.currentTimeMillis;

      let id = 0;

      for (const { at, senders } of RECORDED) {
        const now = yield* Clock.currentTimeMillis;

        yield* TestClock.adjust(Math.max(0, start + at - now));

        const first = id;

        yield* Effect.forEach(
          Array.from(senders, (_, offset) => first + offset + 1),
          (next) => add(next, { ...ordinary, role: "cc" }),
          { discard: true }
        );
        id += senders.length;

        yield* tick;
      }

      expect(id).toBe(81);
      expect(state.sent).toEqual([]);

      yield* TestClock.adjust("24 hours");
      expect(state.sent).toEqual([]);

      yield* add(82, ordinary);
      yield* tick;

      expect(state.sent).toEqual([
        [82, ...Array.from({ length: 31 }, (_, index) => index + 1)],
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.each([
  ["signed and direct", {}, true],
  ["unsigned", { verified: false }, false],
  ["a copy", { cc: true, copy: true }, false],
  ["quiet", { quiet: true }, false],
  ["from a longer name", { from: "phone-2" }, false],
  ["from the same row in a project", { from: "project/phone" }, false],
  ["only claiming the name", { sender: "peer" }, false],
] as const)(
  "mail that is %s is checked against the exact list",
  (_, change, counts) => {
    const { received } = mail(1, { ...ordinary, sender: "phone" });

    Object.assign(received, change);
    expect(listedSender(received, ["phone"])).toBe(counts);
    expect(listedSender(received, [])).toBe(false);
  }
);
