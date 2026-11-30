import { DatabaseSync } from "node:sqlite";

import { runCommand } from "@rat-king/ratking-client/process";
import { Clock, Effect, Schema } from "effect";

export class RelayFault extends Schema.TaggedError<RelayFault>()("RelayFault", {
  reason: Schema.String,
}) {}

export const local = <A>(reason: string, tryRead: () => A) =>
  Effect.try({ catch: () => new RelayFault({ reason }), try: tryRead });

const Projection = Schema.Struct({
  archived_at: Schema.NullOr(Schema.String),
  completed_at: Schema.NullOr(Schema.String),
  deleted_at: Schema.NullOr(Schema.String),
  run_id: Schema.NullOr(Schema.String),
});

const ThreadView = Schema.Struct({
  activeRunId: Schema.NullOr(Schema.String),
  archived: Schema.Boolean,
  latestRunId: Schema.NullOr(Schema.String),
  pendingRequestCount: Schema.Int,
  status: Schema.String,
  threadId: Schema.String,
});

const Show = Schema.fromJsonString(Schema.Struct({ thread: ThreadView }));

const Accepted = Schema.fromJsonString(
  Schema.Struct({
    delivery: Schema.Literals(["started", "queued"]),
    runId: Schema.NonEmptyString,
    threadId: Schema.NonEmptyString,
  })
);

export type AcceptedWake = typeof Accepted.Type;

const idle = new Set([
  "idle",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export const wakeCheck = ({
  thread,
  projection,
  now,
  quietMs,
}: {
  readonly thread: typeof ThreadView.Type;
  readonly projection: typeof Projection.Type;
  readonly now: number;
  readonly quietMs: number;
}) => {
  const quietSince = Date.parse(projection.completed_at ?? "");

  return !thread.archived &&
    projection.archived_at === null &&
    projection.deleted_at === null &&
    idle.has(thread.status) &&
    thread.activeRunId === null &&
    thread.pendingRequestCount === 0 &&
    projection.run_id !== null &&
    thread.latestRunId === projection.run_id &&
    Number.isFinite(quietSince) &&
    now - quietSince >= quietMs
    ? {
        checkedAt: now,
        pendingRequestCount: thread.pendingRequestCount,
        quietSince,
        settledRun: projection.run_id,
        status: thread.status,
      }
    : undefined;
};

export const t3 = (binary: string, base: string) => {
  const projection = (thread: string) =>
    local("T3 projection is unavailable", () => {
      const db = new DatabaseSync(`${base}/userdata/statev2.sqlite`, {
        readOnly: true,
      });

      try {
        const row = db
          .prepare(`SELECT t.archived_at, t.deleted_at, r.completed_at, r.run_id
        FROM orchestration_v2_projection_threads t
        LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
          SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = t.thread_id ORDER BY ordinal DESC LIMIT 1
        ) WHERE t.thread_id = ?`)
          .get(thread);

        return row === undefined
          ? undefined
          : Schema.decodeUnknownSync(Projection)(row);
      } finally {
        db.close();
      }
    });

  const check = Effect.fn("T3Relay.check")(function* check(
    threadId: string,
    quietMs: number
  ) {
    const shown = yield* runCommand([
      binary,
      "thread",
      "show",
      "--base-dir",
      base,
      "--messages",
      "0",
      "--json",
      threadId,
    ]);

    if (shown.code !== 0) {
      return null;
    }

    const { thread } = yield* Schema.decodeEffect(Show)(shown.stdout);

    const latest = yield* projection(threadId);

    if (latest === undefined || thread.threadId !== threadId) {
      return null;
    }

    return (
      wakeCheck({
        now: yield* Clock.currentTimeMillis,
        projection: latest,
        quietMs,
        thread,
      }) ?? null
    );
  });

  const send = Effect.fn("T3Relay.deliver")(function* send(
    threadId: string,
    text: string
  ) {
    const sent = yield* runCommand(
      [binary, "thread", "send", "--base-dir", base, "--json", threadId, "-"],
      new TextEncoder().encode(text)
    );

    if (sent.code === 2) {
      return null;
    }

    if (sent.code !== 0) {
      return yield* new RelayFault({ reason: "T3 acceptance is unknown" });
    }

    const receipt = yield* Schema.decodeEffect(Accepted)(sent.stdout);

    if (receipt.threadId !== threadId) {
      return yield* new RelayFault({
        reason: "T3 acceptance is for a different thread",
      });
    }

    return receipt;
  });

  return { check, projection, send };
};
