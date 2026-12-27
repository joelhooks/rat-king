import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { journal } from "../src/t3-journal.ts";
import { t3 } from "../src/t3-wake.ts";
import { t3Record } from "./t3-record.ts";

const marker = "[rat-king batch 1]\n";

const Message = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  run: Schema.NullOr(Schema.Literals(["run-1", "gone"])),
  text: Schema.Literals([
    marker,
    `${marker}a letter`,
    `quoted: ${marker}`,
    "[rat-king batch 2]\na letter",
    "",
  ]),
  where: Schema.Literals(["thread-1", "thread-1", "thread-2"]),
});

const Item = Schema.Struct({
  answer: Schema.NullOr(
    Schema.Literals([
      `${marker}a letter`,
      `quoted: ${marker}`,
      "[rat-king batch 2]\na letter",
    ])
  ),
  listed: Schema.Boolean,
  question: Schema.Literals(["Which one?", `${marker}a letter`]),
  where: Schema.Literals(["thread-1", "thread-1", "thread-2"]),
});

const Run = Schema.Struct({
  status: Schema.Literals([
    "running",
    "queued",
    "completed",
    "failed",
    "interrupted",
    "cancelled",
  ]),
  where: Schema.Literals(["thread-1", "thread-1", "thread-2"]),
});

const here = <A extends { readonly where: string }>(rows: readonly A[]) =>
  rows.filter(({ where }) => where === "thread-1");

it.effect.prop(
  "a send left a trace if any message in its thread starts with the marker; without one, a running turn there still counts; and T3 took it as an answer if any answer to a question there starts with the marker",
  [
    Arbitrary.schema(
      Schema.Struct({
        items: Schema.Array(Item).check(Schema.isMaxLength(3)),
        messages: Schema.Array(Message).check(Schema.isMaxLength(4)),
        runs: Schema.Array(Run).check(Schema.isMaxLength(4)),
      })
    ),
  ],
  ([{ items, messages, runs }]) =>
    Effect.gen(function* traces() {
      const { base, db } = yield* t3Record("thread-1");

      for (const [index, { role, run, text, where }] of messages.entries()) {
        db.prepare(
          "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?)"
        ).run(`message-${index}`, where, run, role, JSON.stringify({ text }));
      }

      for (const { answer, listed, question, where } of items) {
        const id = listed ? "0" : question;
        const answers = { [id]: listed ? [answer] : answer, other: "yes" };

        db.prepare(
          "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'user_input_request', 'completed', ?, 'run-1', NULL)"
        ).run(
          where,
          JSON.stringify({
            questionAnswer:
              answer === null
                ? undefined
                : { answers, questionTextById: { [id]: question } },
            questions: [{ id, question }],
          })
        );
      }

      for (const [index, { status, where }] of runs.entries()) {
        db.prepare(
          "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, '{}')"
        ).run(
          `run-${index}`,
          where,
          index,
          status,
          status === "running" || status === "queued"
            ? null
            : "2026-01-01T00:00:00.000Z"
        );
      }

      const found = here(messages).some(({ text }) => text.startsWith(marker));
      const running = here(runs).some(({ status }) => status === "running");
      const quiet = running ? "running" : "none";

      expect(yield* t3("fake-t3", base).trace("thread-1", marker)).toBe(
        found ? "found" : quiet
      );
      expect(yield* t3("fake-t3", base).tookAsAnswer("thread-1", marker)).toBe(
        here(items).some(({ answer }) => answer?.startsWith(marker) === true)
      );

      db.exec("ALTER TABLE orchestration_v2_projection_messages RENAME TO x");
      expect(
        yield* Effect.flip(t3("fake-t3", base).trace("thread-1", marker))
      ).toMatchObject({
        reason: "Could not look for a trace of the send in T3",
      });
      db.exec("ALTER TABLE orchestration_v2_projection_turn_items RENAME TO y");
      expect(
        yield* Effect.flip(t3("fake-t3", base).tookAsAnswer("thread-1", marker))
      ).toMatchObject({
        reason: "Could not look for the send among T3's answers",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 100 } }
);

const Attempt = Schema.Struct({
  letters: Schema.Array(Schema.Literals(["mail-1", "mail-2", "mail-3"])).check(
    Schema.isMaxLength(2)
  ),
  seat: Schema.Literals(["example/a", "example/b"]),
  settle: Schema.Literals(["run-1", "run-2", "next:mail-1"]),
});

it.effect.prop(
  "a letter is given up on once per thread, whichever turn carried it, and an attempt without letters once per turn",
  [
    Arbitrary.schema(
      Schema.Array(Attempt).check(Schema.isMinLength(1), Schema.isMaxLength(8))
    ),
  ],
  ([attempts]) =>
    Effect.gen(function* givenUp() {
      const receipts = journal(new DatabaseSync(":memory:"));
      const before = new Set<string>();

      yield* receipts.init;

      for (const { letters, seat, settle } of attempts) {
        const keys = (letters.length === 0 ? [settle] : letters).map(
          (key) => `${seat} ${key}`
        );

        yield* receipts.begin(
          seat,
          {
            activeRunId: null,
            checkedAt: 1,
            pendingRequestCount: 0,
            projectionSchema: 120,
            quietMs: 0,
            quietSince: 0,
            settledRun: settle,
            status: "completed",
          },
          letters,
          marker
        );
        expect(yield* receipts.released(seat, settle)).toBe(
          keys.some((key) => before.has(key))
        );
        yield* receipts.release(seat, settle);
        expect(yield* receipts.uncertain(seat)).toBeNull();

        for (const key of keys) {
          before.add(key);
        }
      }
    }),
  { arbitrary: { runs: 200 } }
);
