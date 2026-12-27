import { DatabaseSync } from "node:sqlite";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { runCommand } from "@rat-king/ratking-client/process";
import { readWakeProjection } from "@rat-king/ratking-client/t3-projection";
import {
  Arbitrary,
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Logger,
  Result,
  Schema,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { diagnosis, t3, wakeCheck } from "../src/t3-wake.ts";

const Condition = Schema.Literals([
  "eligible",
  "approval",
  "active",
  "archived",
  "deleted",
  "stale",
  "too-recent",
  "future",
  "invalid-date",
  "initial",
  "fallback",
  "rolled_back",
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const statuses: Partial<Record<typeof Condition.Type, string>> = {
  initial: "idle",
  preparing: "preparing",
  queued: "queued",
  rolled_back: "rolled_back",
  running: "running",
  starting: "starting",
  waiting: "waiting",
};

it.prop(
  "only an idle, unblocked thread whose current run settled outside the quiet window can wake",
  [
    Arbitrary.schema(Condition),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 120, minimum: 1 }))
    ),
  ],
  ([condition, minutes]) => {
    const now = Date.UTC(2026, 0, 1);

    const quietMs = minutes * 60_000;

    let time = now - quietMs;

    if (condition === "too-recent") {
      time += 1;
    } else if (condition === "future") {
      time = now + 1;
    }

    const completed = DateTime.formatIso(DateTime.makeUnsafe(time));

    const completion = new Map([
      ["invalid-date", "not a date"],
      ["fallback", null],
    ]);

    const latestRunId = new Map([
      ["initial", null],
      ["stale", "run-2"],
    ]);

    const proof = wakeCheck({
      now,
      projection: {
        archived_at: condition === "archived" ? completed : null,
        completed_at: completion.has(condition)
          ? (completion.get(condition) ?? null)
          : completed,
        created_at: completed,
        deleted_at: condition === "deleted" ? completed : null,
        run_id: condition === "initial" ? null : "run-1",
        updated_at: completed,
      },
      quietMs,
      thread: {
        activeRunId: condition === "active" ? "run-2" : null,
        archived: false,
        latestRunId: latestRunId.has(condition)
          ? (latestRunId.get(condition) ?? null)
          : "run-1",
        pendingRequestCount: condition === "approval" ? 1 : 0,
        status: statuses[condition] ?? "completed",
        threadId: "thread-1",
      },
    });

    expect(proof !== undefined).toBe(
      ["eligible", "initial", "fallback", "rolled_back"].includes(condition)
    );
  }
);

const Fixture = Schema.Literals([
  "idle",
  "completed",
  "running",
  "waiting",
  "pending",
  "archived",
]);

const date = "1969-12-31T23:59:00.000Z";

const fixture = (state: typeof Fixture.Type, pendingCount: number, items = 0) =>
  Effect.gen(function* makeFixture() {
    const fs = yield* FileSystem.FileSystem;

    const base = yield* fs.makeTempDirectoryScoped();

    yield* fs.makeDirectory(`${base}/userdata`);

    const file = `${base}/userdata/statev2.sqlite`;

    const db = new DatabaseSync(file);

    try {
      db.exec(`
        BEGIN;
        CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT, payload_json TEXT);
        CREATE UNIQUE INDEX runs_ordinal ON orchestration_v2_projection_runs(thread_id, ordinal);
        CREATE INDEX runs_status ON orchestration_v2_projection_runs(thread_id, status);
        CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT);
        CREATE INDEX requests_status ON orchestration_v2_projection_runtime_requests(thread_id, status);
        CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, role TEXT, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, payload_json TEXT);
        CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, run_id TEXT, status TEXT, completion_delivery_state TEXT, origin TEXT);
        CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, type TEXT, status TEXT, payload_json TEXT, run_id TEXT);
        CREATE INDEX items_type_status ON orchestration_v2_projection_turn_items(thread_id, type, status);
        INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('other-thread', 'pending'), ('thread-1', 'resolved');
      `);

      db.prepare(
        `INSERT INTO orchestration_v2_projection_threads VALUES ('thread-1', ?, NULL, ?, ?, '{}')`
      ).run(state === "archived" ? date : null, date, date);

      if (state !== "idle") {
        const live = state === "running" || state === "waiting";

        db.prepare(
          `INSERT INTO orchestration_v2_projection_runs VALUES ('run-1', 'thread-1', 1, ?, ?, '{}')`
        ).run(live ? state : "completed", live ? null : date);
      }

      db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 WHERE ? > 0 UNION ALL SELECT n+1 FROM seq WHERE n < ?)
        INSERT INTO orchestration_v2_projection_runtime_requests SELECT 'thread-1', 'pending' FROM seq`).run(
        pendingCount,
        pendingCount
      );

      db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 WHERE ? > 0 UNION ALL SELECT n+1 FROM seq WHERE n < ?)
        INSERT INTO orchestration_v2_projection_turn_items SELECT 'thread-1', 'assistant_message', 'completed', '{}', NULL FROM seq`).run(
        items,
        items
      );
      db.exec("COMMIT");
    } finally {
      db.close();
    }

    return { base, file };
  });

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("Unexpected thread show")
);

it.effect.prop(
  "maps indexed T3 rows and holds live runs, pending requests and archived threads without a subprocess",
  [
    Arbitrary.schema(Fixture),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 6, minimum: 1 }))
    ),
  ],
  ([state, count]) =>
    Effect.gen(function* mapping() {
      const pending = state === "pending" ? count : 0;

      const { base, file } = yield* fixture(state, pending);

      const row = yield* readWakeProjection(file, "thread-1");

      expect(row).toMatchObject({
        activeRunId:
          state === "running" || state === "waiting" ? "run-1" : null,
        archived_at: state === "archived" ? date : null,
        pendingRequestCount: pending,
        run_id: state === "idle" ? null : "run-1",
        status:
          state === "pending" || state === "archived" ? "completed" : state,
      });

      const proof = yield* t3("fake-t3", base).check("thread-1", 0);

      expect(proof !== null).toBe(state === "idle" || state === "completed");
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      Effect.provide(NodeServices.layer)
    )
);

const endedAt = (minutes: number | null) =>
  minutes === null ? null : `1969-12-31T23:0${minutes}:00.000Z`;

const limitedRuns = {
  "a later turn finished": [["failed", 1], ["completed", 2], null],
  "it retried and finished": [["completed", 1], null, null],
  "it was the last turn": [
    ["failed", 1],
    null,
    "T3 may present a different run after a usage limit",
  ],
  "the turn after it is still queued": [
    ["failed", 1],
    ["queued", null],
    "T3 may present a different run after a usage limit",
  ],
  "the turn after it was cancelled before it started": [
    ["failed", 1],
    ["cancelled", 2],
    "T3 may present a different run after a usage limit",
  ],
} as const;

it.effect.each(
  Object.entries(limitedRuns).map(
    ([name, [limited, after, reason]]) =>
      [name, reason, limited, after] as const
  )
)(
  "a usage limit sends the wake check to T3 only while T3 shows that turn: when %s, the reason is %s",
  ([, reason, limited, after]) =>
    Effect.gen(function* limitedTurn() {
      const { file } = yield* fixture("idle", 0);
      const db = new DatabaseSync(file);

      const run = db.prepare(
        "INSERT INTO orchestration_v2_projection_runs VALUES (?, 'thread-1', ?, ?, ?, '{}')"
      );

      try {
        run.run("limited", 1, limited[0], endedAt(limited[1]));

        if (after !== null) {
          run.run("after", 2, after[0], endedAt(after[1]));
        }

        db.exec(
          `INSERT INTO orchestration_v2_projection_turn_items VALUES ('thread-1', 'error', 'failed', '{"failure":{"class":"usage_limit"}}', 'limited')`
        );
      } finally {
        db.close();
      }

      const row = yield* readWakeProjection(file, "thread-1");

      expect(row?.fallbackReason).toBe(reason);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "checks a 17,000-item thread in under a second without spawning thread show",
  () =>
    Effect.gen(function* timing() {
      const { base } = yield* fixture("completed", 0, 17_000);

      const started = performance.now();

      const proof = yield* t3("fake-t3", base).check("thread-1", 0);

      expect(performance.now() - started).toBeLessThan(1000);

      expect(proof?.settledRun).toBe("run-1");
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      Effect.provide(NodeServices.layer)
    )
);

it.effect.each([true, false])(
  "stderr capture %s drains a chatty child and keeps only the opted-in byte tail",
  (capture) =>
    Effect.gen(function* stderrTail() {
      const result = yield* runCommand(
        [
          process.execPath,
          "-e",
          "process.stderr.write('x'.repeat(1048576)); process.stderr.write('end'); process.stdout.write('ok')",
        ],
        undefined,
        capture ? { captureStderrTail: true } : undefined
      );

      const expected = { code: 0, stdout: "ok" };
      expect(result).toStrictEqual(
        capture
          ? { ...expected, stderrTail: `${"x".repeat(4093)}end` }
          : expected
      );
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.each([
  ["never starts", undefined, "unavailable"],
  ["is killed partway", "#!/bin/sh\nkill -9 $$\n", "unknown"],
  [
    "is a script whose program is missing",
    '#!/bin/sh\nexec /nonexistent/t3 "$@"\n',
    "unavailable",
  ],
  [
    "is a script whose program isn't executable",
    '#!/bin/sh\nexec /etc/hosts "$@"\n',
    "unavailable",
  ],
  [
    "exits 127 with its own message",
    "#!/bin/sh\necho 'no such command' >&2\nexit 127\n",
    "unknown",
  ],
  [
    "passes on another script's error",
    '#!/bin/sh\necho "$(dirname $0)/t4: line 2: /nonexistent: No such file or directory" >&2\nexit 127\n',
    "unknown",
  ],
  [
    "prints the shell's error line but exits 1",
    '#!/bin/sh\necho "$0: line 2: /nonexistent: No such file or directory" >&2\nexit 1\n',
    "unknown",
  ],
  [
    "prints a second line after the shell's error line",
    '#!/bin/sh\necho "$0: line 2: /nonexistent: No such file or directory" >&2\necho working >&2\nexit 127\n',
    "unknown",
  ],
  [
    "prints its own path and then ordinary text",
    '#!/bin/sh\necho "$0: working" >&2\nexit 127\n',
    "unknown",
  ],
  [
    "does something before its program turns out to be missing",
    '#!/bin/sh\necho working >&2\nexec /nonexistent/t3 "$@"\n',
    "unknown",
  ],
  [
    "prints a result before its program turns out to be missing",
    '#!/bin/sh\necho working\nexec /nonexistent/t3 "$@"\n',
    "unknown",
  ],
] as const)(
  "a send whose T3 command %s is only called unsent when nothing ran",
  ([, script, outcome]) =>
    Effect.gen(function* notStarted() {
      const fs = yield* FileSystem.FileSystem;
      const { base } = yield* fixture("completed", 0);
      const binary = `${base}/t3`;

      if (script !== undefined) {
        yield* fs.writeFileString(binary, script, { mode: 0o700 });
      }

      const proof = {
        activeRunId: null,
        checkedAt: 0,
        pendingRequestCount: 0,
        projectionSchema: 120,
        quietMs: 0,
        quietSince: 0,
        settledRun: "run-1",
        status: "completed",
      };

      expect(
        yield* t3(binary, base)
          .send("thread-1", "quoted mail", proof)
          .pipe(Effect.orElseSucceed(() => "unknown"))
      ).toBe(outcome);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const scheduled = { scheduledTaskId: "task-1" };

it.effect.each([
  ["claudeAgent", "running", "native-new"],
  ["codex", "running", "native-new"],
  ["antigravity", "running", null],
  ["claudeAgent", "completed", null],
  ["claudeAgent", "running", null, "../native"],
  ["claudeAgent", "running", "native-new", "native-new", true, []],
  ["claudeAgent", "running", "native-new", "native-new", true, [{}]],
  ["codex", "running", null, "native-new", true, [scheduled]],
  ["codex", "running", null, "native-new", true, [scheduled, {}]],
  ["codex", "running", "native-new", "native-new", true, [{}, scheduled]],
  ["codex", "running", "native-new", "native-new", false, [scheduled]],
] as const)(
  "the hook session of a %s turn that is %s is %s, even after the thread changed agents; only a fresh turn whose first prompt came from a schedule has none (%s, fresh %j, prompts %j)",
  ([
    driver,
    status,
    session,
    nativeId = "native-new",
    freshContext = false,
    prompts = [],
  ]) =>
    Effect.gen(function* hookSession() {
      const { base, file } = yield* fixture(status, 0);

      const db = new DatabaseSync(file);

      try {
        db.exec(`ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN provider_thread_id TEXT;
          ALTER TABLE orchestration_v2_projection_provider_threads ADD COLUMN driver TEXT;
          `);
        db.prepare(
          "UPDATE orchestration_v2_projection_runs SET payload_json = ?"
        ).run(JSON.stringify({ freshContext, providerThreadId: "new" }));

        const add = db.prepare(
          "INSERT INTO orchestration_v2_projection_provider_threads (thread_id, payload_json, provider_thread_id, driver) VALUES ('thread-1', ?, ?, ?)"
        );

        add.run(
          JSON.stringify({ nativeThreadRef: { nativeId } }),
          "new",
          driver
        );
        add.run(
          JSON.stringify({ nativeThreadRef: { nativeId: "native-old" } }),
          "old",
          "codex"
        );
        db.exec(
          "ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN ordinal INTEGER"
        );

        for (const [index, prompt] of [...prompts.entries()].toReversed()) {
          db.prepare(
            "INSERT INTO orchestration_v2_projection_turn_items (thread_id, type, payload_json, run_id, ordinal) VALUES ('thread-1', 'user_message', ?, 'run-1', ?)"
          ).run(JSON.stringify(prompt), index);
        }

        expect(yield* t3("fake-t3", base).hookSession("thread-1")).toBe(
          session
        );
      } finally {
        db.close();
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  "running",
  "waiting",
  "pending",
  "archived",
  "completed",
  "idle",
  "answered",
  "failed-send",
] as const)(
  "VIP gate on %s admits only settled work and distinguishes answered receipts",
  (state) =>
    Effect.gen(function* vipGate() {
      const { base, file } = yield* fixture(
        state === "answered" || state === "failed-send" ? "completed" : state,
        state === "pending" ? 1 : 0
      );

      const db = new DatabaseSync(file);

      try {
        db.exec(`INSERT INTO orchestration_v2_projection_provider_threads VALUES ('thread-1', '{"pendingBackgroundTasks":[{}]}');
      INSERT INTO orchestration_v2_projection_subagents VALUES ('thread-1','run-1','interrupted','disposed','app_owned')`);
        db.exec(
          `UPDATE orchestration_v2_projection_runs SET payload_json = '{"startedAt":"2026-01-01T00:00:00.000Z"}'`
        );
        const adapter = t3("fake-t3", base);
        expect(yield* adapter.runningSince("thread-1")).toBe(
          state === "running" ? Date.UTC(2026, 0, 1) : null
        );

        const gate = {
          hold: () => Effect.void,
          prioritySender: true,
          seat: "test-seat",
        };

        const proof = yield* adapter.check("thread-1", 0, gate);
        expect(proof !== null).toBe(
          ["answered", "idle", "completed", "failed-send"].includes(state)
        );

        if (proof !== null) {
          expect(proof.activeRunId).toBeNull();
          const delivery = state === "idle" ? "queued" : "started";

          const receipt =
            state === "answered"
              ? {
                  delivery: "answered",
                  requestId: "request-1",
                  threadId: "thread-1",
                }
              : { delivery, runId: "next-run", threadId: "thread-1" };

          if (state === "completed") {
            Object.assign(receipt, { messageId: "message-1" });
          }

          const stdout = Stream.succeed(
            new TextEncoder().encode(JSON.stringify(receipt))
          );

          const fake = ChildProcessSpawner.make((command) =>
            Effect.sync(() => {
              if (ChildProcess.isStandardCommand(command)) {
                expect(command.args).toEqual([
                  "thread",
                  "send",
                  "--base-dir",
                  base,
                  "--json",
                  "thread-1",
                  "-",
                ]);
              }

              return ChildProcessSpawner.makeHandle({
                all: stdout,
                exitCode: Effect.succeed(
                  ChildProcessSpawner.ExitCode(state === "failed-send" ? 17 : 0)
                ),
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                pid: ChildProcessSpawner.ProcessId(1),
                stderr: Stream.succeed(
                  new TextEncoder().encode(
                    "EACCES\nquoted mail\nECONNRESET private\nETIMEDOUT confidential"
                  )
                ),
                stdin: Sink.drain,
                stdout,
                unref: Effect.succeed(Effect.void),
              });
            })
          );

          const sent = adapter
            .send("thread-1", "quoted mail", proof)
            .pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                fake
              )
            );

          if (state === "failed-send") {
            expect(yield* Effect.flip(sent)).toMatchObject({
              reason:
                "T3 acceptance is unknown (exit 17; stderr: access denied, connection lost, timeout)",
            });
          } else {
            expect(yield* sent).toEqual(receipt);
          }

          db.exec(
            "INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('thread-1','pending')"
          );
          expect(
            yield* adapter.send("thread-1", "quoted mail", proof)
          ).toBeNull();
        }
      } finally {
        db.close();
      }
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
      Effect.provide(NodeServices.layer)
    )
);

it.effect.each([
  "missing-fields",
  "ambiguous",
  "pending",
  "unknown",
  "timeout",
  "relay-timeout",
])(
  "fallback for %s logs a scoped reason, checks safety and bounds the live relay deadline",
  (mode) =>
    Effect.gen(function* fallback() {
      const { base, file } = yield* fixture(
        "completed",
        mode === "pending" ? 1 : 0
      );

      const db = new DatabaseSync(file);

      try {
        if (mode === "ambiguous" || mode === "pending") {
          db.exec(
            `INSERT INTO orchestration_v2_projection_provider_threads VALUES ('thread-1', '{"pendingBackgroundTasks":[{}]}')`
          );
        } else if (mode === "unknown") {
          db.exec(
            `UPDATE orchestration_v2_projection_runs SET status = 'future-status'`
          );
        } else {
          db.exec(`DROP TABLE orchestration_v2_projection_runtime_requests`);
        }
      } finally {
        db.close();
      }

      const stdout = Stream.succeed(
        new TextEncoder().encode(
          JSON.stringify({
            thread: {
              activeRunId: null,
              archived: false,
              latestRunId: "run-1",
              pendingRequestCount: 0,
              status: "completed",
              threadId: "thread-1",
            },
          })
        )
      );

      const logs: unknown[] = [];

      const capture = Logger.layer([
        Logger.make(({ message }) => logs.push(message)),
      ]);

      const spawned: string[][] = [];

      const spawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (ChildProcess.isStandardCommand(command)) {
            spawned.push([command.command, ...command.args.map(String)]);
          }

          return ChildProcessSpawner.makeHandle({
            all: stdout,
            exitCode: Effect.sleep(
              mode === "timeout" ? "91 seconds" : "60 seconds"
            ).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            pid: ChildProcessSpawner.ProcessId(1),
            stderr: Stream.empty,
            stdin: Sink.drain,
            stdout,
            unref: Effect.succeed(Effect.void),
          });
        })
      );

      const checked = yield* t3("fake-t3", base)
        .check(
          "thread-1",
          0,
          mode === "relay-timeout"
            ? {
                hold: () => Effect.void,
                prioritySender: true,
                seat: "example/seat",
              }
            : undefined
        )
        .pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner
          ),
          Effect.provide(capture),
          Effect.result,
          Effect.forkScoped
        );

      const deadline = mode === "timeout" ? "90 seconds" : "60 seconds";
      yield* TestClock.adjust(
        mode === "relay-timeout" ? "15 seconds" : deadline
      );

      const result = yield* Fiber.join(checked);

      expect(spawned).toEqual([
        [
          "fake-t3",
          "thread",
          "show",
          "--base-dir",
          base,
          "--messages",
          "0",
          "--json",
          "thread-1",
        ],
      ]);

      let reason = "projection row or fields unavailable";

      if (mode === "ambiguous" || mode === "pending") {
        reason = "background work may hold completion";
      } else if (mode === "unknown") {
        reason = "projection contains an unknown run status";
      }

      expect(logs.map(String)).toEqual([
        `T3 wake check falling back to thread show: ${reason} (${mode === "relay-timeout" ? "example/seat" : "thread-1"})`,
      ]);

      expect(Result.isFailure(result)).toBe(mode.endsWith("timeout"));

      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({ reason: "Command timed out" });
      } else {
        expect(result.success?.settledRun ?? null).toBe(
          mode === "unknown" || mode === "pending" ? null : "run-1"
        );
      }
    }).pipe(Effect.provide(NodeServices.layer))
);

it.each([
  [
    `ERROR (#1): ServerAuthSessionTokenIssueError: Failed to issue session token.
    at SessionStore.issue (file:///t3/EnvironmentAuth.mjs:369:28523) {
  [cause]: PersistenceSqlError: SQL error in AuthSessionRepository.create:query {
    [cause]: effect/sql/SqlError/LockTimeoutError: Failed to execute statement {
      [cause]: Error: database is locked
    }
  }
}
`,
    "database busy",
  ],
  [
    "Could not reach the T3 Code server at http://127.0.0.1:1. fetch failed\n",
    "server unreachable",
  ],
  ["database is locked\ndatabase is locked\n", "database busy"],
  ["quoted mail\n}\n}\n", "unclassified"],
  ["\n", "empty"],
])("%j is logged as %s", (stderr, category) => {
  expect(diagnosis(stderr)).toBe(category);
});
