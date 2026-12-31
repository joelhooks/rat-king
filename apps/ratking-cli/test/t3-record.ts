import { DatabaseSync } from "node:sqlite";

import type { Schema } from "effect";
import { DateTime, Effect, FileSystem } from "effect";

const watchId = "message:awakes:watch-1:key";

const monitor = { source: { kind: "monitor" } };

const compactId = "idle-compact:thread-1:key";

const compact = "/compact";

const starters = {
  "T3, to compact": {
    createdBy: "agent",
    creationSource: "server",
    id: compactId,
    idleCompaction: "beforeCacheExpires",
    text: compact,
  },
  "a message with another id": {
    createdBy: "agent",
    creationSource: "server",
    id: "message:monitor:key",
    notification: monitor,
  },
  "a person": {
    createdBy: "user",
    creationSource: "web",
    id: "message:app",
  },
  "a person typing /compact": {
    createdBy: "user",
    creationSource: "web",
    id: "message:app",
    text: compact,
  },
  "a person's app that chose a watch's id": {
    createdBy: "user",
    creationSource: "server",
    id: watchId,
    notification: monitor,
  },
  "a person's app, to compact": {
    createdBy: "user",
    creationSource: "mobile",
    id: "message:app",
    idleCompaction: "onReturn",
    text: compact,
  },
  "a schedule": {
    createdBy: "agent",
    creationSource: "mcp",
    id: "message:mcp:scheduled-task:key",
  },
  "a system message with a watch's id": {
    createdBy: "system",
    creationSource: "server",
    id: watchId,
    notification: monitor,
  },
  "a tool that chose a watch's id": {
    createdBy: "agent",
    creationSource: "mcp",
    id: watchId,
    notification: monitor,
  },
  "a watch": {
    createdBy: "agent",
    creationSource: "server",
    id: watchId,
    notification: monitor,
  },
  "an older T3, to compact": {
    createdBy: "agent",
    creationSource: "server",
    id: compactId,
    text: compact,
  },
  "another notification with a watch's id": {
    createdBy: "agent",
    creationSource: "server",
    id: watchId,
    notification: { source: { kind: "delegated_task" } },
  },
  "the relay": {
    createdBy: "agent",
    creationSource: "mcp",
    id: "message:mcp:client",
  },
  "the server, to compact on a person's return": {
    createdBy: "agent",
    creationSource: "server",
    id: compactId,
    idleCompaction: "onReturn",
    text: compact,
  },
};

export type Starter = keyof typeof starters;

const hiddenInT3: ReadonlySet<Starter> = new Set<Starter>([
  "T3, to compact",
  "a person's app, to compact",
  "the server, to compact on a person's return",
  "an older T3, to compact",
]);

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));

export const t3Record = Effect.fn("Test.t3Record")(function* t3Record(
  thread: string
) {
  const fs = yield* FileSystem.FileSystem;
  const base = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(`${base}/userdata`);

  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(`${base}/userdata/statev2.sqlite`)),
    (open) =>
      Effect.sync(() => {
        open.close();
      })
  );

  db.exec(`
    PRAGMA journal_mode = MEMORY;
    PRAGMA synchronous = OFF;
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, created_at TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT, completed_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runtime_requests (thread_id TEXT, status TEXT, resolved_at TEXT, runtime_request_id TEXT);
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, role TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_subagents (thread_id TEXT, run_id TEXT, status TEXT, completion_delivery_state TEXT, origin TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, type TEXT, status TEXT, payload_json TEXT, run_id TEXT, updated_at TEXT);
    CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_kind TEXT, stream_id TEXT, event_type TEXT, occurred_at TEXT, payload_json TEXT);
  `);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_threads VALUES (?, NULL, NULL, ?, ?, '{}')"
  ).run(thread, iso(0), iso(0));

  const logs = (
    type: string,
    occurredAt: string,
    where = thread,
    payload: Schema.Json = {}
  ) => {
    db.prepare(
      "INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at, payload_json) VALUES ('thread', ?, ?, ?, ?)"
    ).run(where, type, occurredAt, JSON.stringify(payload));
  };

  logs("thread.created", iso(0));
  logs("thread.visit-recorded", iso(0), "neighbour");

  let runs = 0;
  const shown: string[] = [];

  const writes = (createdBy: "agent" | "user", id = `message:${runs}:more`) => {
    db.prepare(
      "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 'user', ?)"
    ).run(id, thread, `run-${runs}`, JSON.stringify({ createdBy }));
  };

  return {
    answered: (at: number, where = thread) => {
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'resolved', ?, 'request-0')"
      ).run(where, iso(at));
    },
    asks: (id: string, where = thread) => {
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, 'pending', NULL, ?)"
      ).run(where, id);
    },
    backgroundWork: () => {
      db.prepare(
        "INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, '{\"pendingBackgroundTasks\":[{}]}')"
      ).run(thread);
    },
    base,
    busy: (entries: number, from: number, to: number) => {
      db.prepare(
        `WITH RECURSIVE entry(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM entry WHERE n < ?1)
          INSERT INTO orchestration_events (aggregate_kind, stream_id, event_type, occurred_at)
          SELECT 'thread', 'neighbour', 'run.updated', strftime('%Y-%m-%dT%H:%M:%fZ', (?2 + (?3 - ?2) * n / ?1) / 1000.0, 'unixepoch') FROM entry WHERE n <= ?1`
      ).run(entries, from, to);
    },
    db,
    ends: (at: number, run = runs, status = "completed") => {
      db.prepare(
        "UPDATE orchestration_v2_projection_runs SET status = ?, completed_at = ? WHERE run_id = ?"
      ).run(status, iso(at), `run-${run}`);

      if (status === "failed" && !shown.includes(`run-${run}`)) {
        shown.push(`run-${run}`);
      }

      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET updated_at = ?"
      ).run(iso(at));
      logs("run.updated", iso(at));
      logs("run.updated", iso(at), "neighbour");
    },
    failsToCompact: () => {
      db.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'compaction', 'failed', '{}', ?, NULL)"
      ).run(thread, `run-${runs}`);
      shown.push(`run-${runs}`);
    },
    latestRun: () => (runs === 0 ? null : `run-${runs}`),
    logs,
    marksItselfRead: (at: number) => {
      const lastVisitedAt = iso(at);

      db.prepare(
        "UPDATE orchestration_v2_projection_threads SET payload_json = ?"
      ).run(JSON.stringify({ lastVisitedAt }));
      logs("thread.metadata-updated", iso(at), thread, { lastVisitedAt });
    },
    shownRun: () => shown.at(-1) ?? null,
    starts: (starter: Starter, at: number) => {
      const { id, ...message } = starters[starter];
      runs += 1;

      if (!hiddenInT3.has(starter)) {
        shown.push(`run-${runs}`);
      }

      const userMessageId = `${id}:${runs}`;

      db.prepare(
        "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'running', NULL, ?)"
      ).run(
        `run-${runs}`,
        thread,
        runs,
        JSON.stringify({ startedAt: iso(at), userMessageId })
      );
      db.prepare(
        "INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, 'user', ?)"
      ).run(userMessageId, thread, `run-${runs}`, JSON.stringify(message));
      logs("run.created", iso(at));
    },
    stopped: (by: "a person" | "an agent", at: number, where = thread) => {
      db.prepare(
        "INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'run_interrupt_request', 'completed', ?, ?, ?)"
      ).run(
        where,
        JSON.stringify(
          by === "a person" ? {} : { stoppedBy: { threadId: "thread-2" } }
        ),
        `run-${runs}`,
        iso(at)
      );
    },
    visited: (at: number, where = thread, type = "thread.visit-recorded") => {
      logs(type, iso(at), where, { lastVisitedAt: iso(0) });
    },
    withdrawn: (at: number) => {
      runs += 1;
      db.prepare(
        "INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, 'cancelled', ?, '{}')"
      ).run(`run-${runs}`, thread, runs, iso(at));
    },
    writes,
  };
});
