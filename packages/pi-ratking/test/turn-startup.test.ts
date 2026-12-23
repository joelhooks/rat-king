import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Turn } from "@rat-king/lexicon/turns";
import type { Settings } from "@rat-king/ratking-client/config";
import { RatKing, ReaderState } from "@rat-king/ratking-client/ratking";
import { Effect, FileSystem, Layer, Option, Schema } from "effect";
import type { Scope } from "effect";
import { HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import type { TurnOutcome } from "../src/turn-outcome.ts";
import { turnReporter } from "../src/turn-record.ts";
import { harness } from "./harness.ts";

const FIRST = 3;

const Run = Schema.Struct({
  cut: Schema.Boolean,
  failed: Schema.Boolean,
  next: Schema.Literals(["settled", "stopped", "recovered", "queued"]),
  waits: Schema.Boolean,
});

const History = Schema.Array(Run).check(Schema.isMaxLength(4));

const settledFailure: typeof Run.Type = {
  cut: false,
  failed: true,
  next: "settled",
  waits: false,
};

const stopThenSlowRetry: readonly (typeof Run.Type)[] = [
  { ...settledFailure, next: "stopped" },
  { ...settledFailure, next: "recovered", waits: true },
  settledFailure,
];

const failure: TurnOutcome = { reason: "error: refused", state: "blocked" };

const stop: TurnOutcome = { state: "done", stopReason: "stop" };

const expectedRecords = (history: typeof History.Type) => {
  const records = [`idle:${FIRST}`];
  let n = FIRST;
  let recovery = false;

  for (const [index, { cut, failed, next, waits }] of history.entries()) {
    if (!recovery) {
      n += 1;
      records.push(`working:${n}`);
    }

    if (cut) {
      records.push(`blocked:${n}`, `working:${n + 1}`);
      n += 1;
    }

    const final = index === history.length - 1;
    recovery = failed && next === "recovered" && !final;

    if (!recovery) {
      const heard = failed && (next !== "stopped" || (final && !waits));
      records.push(`${heard ? "blocked" : "done"}:${n}`);
    }
  }

  return records;
};

const replay = (history: typeof History.Type, liveAt: number) =>
  Effect.gen(function* replayHistory() {
    const fs = yield* FileSystem.FileSystem;
    const state = yield* fs.makeTempDirectoryScoped();
    const sent: string[] = [];
    let ready = false;

    const layer = Layer.mergeAll(
      harness(
        state,
        HttpClient.make(() => Effect.die("Unexpected HTTP")),
        [],
        { turnRecords: true }
      ),
      Layer.mock(RatKing, {
        send: (_owner, body) =>
          Effect.gen(function* send() {
            const record = yield* Schema.decodeUnknownEffect(Turn)(body).pipe(
              Effect.orDie
            );

            sent.push(`${record.state}:${record.turnId.split(":").at(-1)}`);

            return {
              did: "did:web:owner.invalid",
              id: "id",
              seq: 1,
              to: "owner",
            };
          }),
        status: Effect.sync(() => ({
          endpoint: "https://mailbox.invalid",
          openAsks: 0,
          quarantine: { count: 0, latest: Option.none() },
          reader: ReaderState.Starting({ reason: "test" }),
          self: ready
            ? Option.some({ did: "did:web:worker.invalid", name: "worker" })
            : Option.none(),
        })),
      })
    );

    const turns = turnReporter(
      {
        alive: () => true,
        env: Option.some("worker"),
        owner: Option.some("owner"),
        pane: Option.none(),
        pid: 1,
        session: "session",
      },
      3
    );

    const counts: number[] = [];

    const steps: readonly Effect.Effect<
      void,
      never,
      RatKing | Scope.Scope | Settings
    >[] = [
      ...history.flatMap(({ cut, failed, next, waits }, index) => {
        const before = history[index - 1];

        return [
          turns.working(
            before?.failed === true &&
              (before.next === "recovered" || before.next === "stopped")
          ),
          turns.ended({
            earlier: cut ? [failure] : [],
            last: failed ? failure : stop,
          }),
          next === "settled" || next === "stopped"
            ? turns.settled(next === "stopped")
            : Effect.void,
          next === "stopped"
            ? turns
                .release()
                .pipe(
                  Effect.provide(layer),
                  Effect.forkScoped({ startImmediately: true }),
                  Effect.asVoid
                )
            : Effect.void,
          waits ? TestClock.adjust("3 seconds") : Effect.void,
        ];
      }),
      turns.quit(),
    ];

    for (const [index, step] of steps.entries()) {
      if (index === liveAt) {
        ready = true;
        yield* turns.idle().pipe(Effect.provide(layer));
      }

      counts.push(sent.length);
      yield* step.pipe(Effect.provide(layer));
    }

    return { counts, sent };
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.prop(
  "each failure Pi did not recover from and no person stopped is reported once, even when a new turn follows at once",
  [History],
  ([rest]) =>
    Effect.gen(function* everyFailure() {
      const history = [...stopThenSlowRetry, ...rest];
      const { sent } = yield* replay(history, 0);

      expect(sent).toEqual(expectedRecords(history));
    }),
  { arbitrary: { runs: 60 }, timeout: 30_000 }
);

it.effect.prop(
  "a reader that goes live late announces the current turn, and never drops the latest failure it missed",
  [History],
  ([middle]) =>
    Effect.gen(function* lateReader() {
      const history = [settledFailure, ...middle, settledFailure];
      const early = yield* replay(history, 0);

      for (const [liveAt, count] of early.counts.entries()) {
        const late = yield* replay(history, liveAt);
        const seen = early.sent.slice(0, count);

        expect(late.sent).toEqual([
          ...(seen.at(-1)?.startsWith("blocked") === true
            ? []
            : seen.filter((record) => record.startsWith("blocked")).slice(-1)),
          ...seen.slice(-1),
          ...early.sent.slice(seen.length),
        ]);
      }
    }),
  { arbitrary: { runs: 20 }, timeout: 30_000 }
);
