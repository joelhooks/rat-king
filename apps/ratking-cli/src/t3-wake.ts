import { DatabaseSync } from "node:sqlite";

import { runCommand } from "@rat-king/ratking-client/process";
import {
  projectionFile,
  readProbeProjection,
  readProjection,
  readWakeProjection,
} from "@rat-king/ratking-client/t3-projection";
import type { Projection } from "@rat-king/ratking-client/t3-projection";
import { Clock, Effect, Schema } from "effect";

export class RelayFault extends Schema.TaggedError<RelayFault>()("RelayFault", {
  reason: Schema.String,
}) {}

export const local = <A>(reason: string, tryRead: () => A) =>
  Effect.try({ catch: () => new RelayFault({ reason }), try: tryRead });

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
    messageId: Schema.optionalKey(Schema.NonEmptyString),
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
  "rolled_back",
]);

interface Gate {
  readonly seat: string;
  readonly queueBusy: boolean;
  readonly hold: (reason: string) => Effect.Effect<void>;
}

const refusal = (
  thread: Pick<
    typeof ThreadView.Type,
    "pendingRequestCount" | "activeRunId" | "status"
  >
) => {
  if (thread.pendingRequestCount !== 0) {
    return "pending request";
  }

  if (thread.activeRunId !== null || !idle.has(thread.status)) {
    return thread.status === "waiting"
      ? "thread waiting"
      : "thread active or not settled";
  }

  return "quiet window or projection mismatch";
};

const runningLatest = (thread: typeof ThreadView.Type) =>
  thread.status === "running" &&
  thread.activeRunId !== null &&
  thread.activeRunId === thread.latestRunId;

export const wakeCheck = ({
  thread,
  projection,
  now,
  quietMs,
  queueBusy = false,
}: {
  readonly queueBusy?: boolean;
  readonly thread: typeof ThreadView.Type;
  readonly projection: typeof Projection.Type;
  readonly now: number;
  readonly quietMs: number;
}) => {
  const quietSince = Date.parse(
    projection.run_id === null
      ? projection.created_at
      : (projection.completed_at ?? projection.updated_at)
  );

  const running = queueBusy && runningLatest(thread);

  return !thread.archived &&
    projection.archived_at === null &&
    projection.deleted_at === null &&
    (running || (idle.has(thread.status) && thread.activeRunId === null)) &&
    thread.pendingRequestCount === 0 &&
    thread.latestRunId === projection.run_id &&
    (projection.run_id === null
      ? thread.status === "idle"
      : thread.status !== "idle") &&
    Number.isFinite(quietSince) &&
    (running || now - quietSince >= quietMs)
    ? {
        activeRunId: thread.activeRunId,
        checkedAt: now,
        pendingRequestCount: thread.pendingRequestCount,
        projectionSchema: 120,
        quietMs,
        quietSince,
        settledRun: projection.run_id ?? `initial:${projection.created_at}`,
        status: thread.status,
      }
    : undefined;
};

export const t3 = (binary: string, base: string) => {
  const file = projectionFile(base);

  const projection = (thread: string) =>
    readProjection(file, thread).pipe(
      Effect.mapError(({ reason }) => new RelayFault({ reason }))
    );

  const acceptedRun = (thread: string, marker: string) =>
    local("Could not reconcile T3 delivery against projection", () => {
      const db = new DatabaseSync(file, { readOnly: true });

      try {
        const rows = db
          .prepare(`SELECT DISTINCT m.run_id AS runId FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
        WHERE m.thread_id = ? AND m.role = 'user' AND substr(json_extract(m.payload_json, '$.text'), 1, length(?)) = ? LIMIT 2`)
          .all(thread, marker, marker);

        const runs = Schema.decodeUnknownSync(
          Schema.Array(Schema.Struct({ runId: Schema.String }))
        )(rows);

        if (runs.length > 1) {
          throw new Error("Ambiguous T3 acceptance");
        }

        return runs[0]?.runId ?? null;
      } finally {
        db.close();
      }
    });

  const show = Effect.fn("T3Relay.show")(function* show(
    threadId: string,
    timeoutMs: number
  ) {
    const shown = yield* runCommand(
      [
        binary,
        "thread",
        "show",
        "--base-dir",
        base,
        "--messages",
        "0",
        "--json",
        threadId,
      ],
      undefined,
      { timeoutMs }
    );

    if (shown.code !== 0) {
      return yield* new RelayFault({ reason: "T3 thread show failed" });
    }

    const { thread } = yield* Schema.decodeEffect(Show)(shown.stdout);

    return thread;
  });

  const wakeProjection = (threadId: string) =>
    readWakeProjection(file, threadId).pipe(
      Effect.map((row) => row ?? null),
      Effect.orElseSucceed(() => null)
    );

  type Snapshot = Effect.Success<ReturnType<typeof wakeProjection>>;

  const fallbackBlocked = (
    current: Snapshot,
    thread: typeof ThreadView.Type,
    queueBusy: boolean
  ) =>
    current !== null &&
    (current.unknownRunStatus === 1 ||
      current.pendingRequestCount !== 0 ||
      current.status === "queued" ||
      (current.activeRunId !== null &&
        !(
          queueBusy &&
          current.status === "running" &&
          runningLatest(thread) &&
          thread.activeRunId === current.activeRunId
        )));

  const fallback = Effect.fn("T3Relay.fallback")(function* fallback(
    threadId: string,
    quietMs: number,
    row: Snapshot,
    gate?: Gate
  ) {
    const reason =
      row?.unknownRunStatus === 1
        ? "projection contains an unknown run status"
        : (row?.fallbackReason ?? "projection row or fields unavailable");

    yield* Effect.logWarning(
      `T3 wake check falling back to thread show: ${reason} (${gate?.seat ?? threadId})`
    );

    const thread = yield* show(threadId, gate === undefined ? 90_000 : 15_000);

    const current = yield* wakeProjection(threadId);

    const latest = current ?? (yield* projection(threadId));

    if (latest === undefined || thread.threadId !== threadId) {
      return yield* new RelayFault({
        reason: "T3 thread show disagrees with the projection",
      });
    }

    const queueBusy = gate?.queueBusy === true;

    if (
      row?.unknownRunStatus === 1 ||
      fallbackBlocked(current, thread, queueBusy)
    ) {
      if (gate !== undefined) {
        yield* gate.hold("projection busy, pending or unknown");
      }

      return null;
    }

    const proof = wakeCheck({
      now: yield* Clock.currentTimeMillis,
      projection: latest,
      queueBusy,
      quietMs,
      thread,
    });

    if (proof === undefined && gate !== undefined) {
      yield* gate.hold(refusal(thread));
    }

    return proof ?? null;
  });

  const check = Effect.fn("T3Relay.check")(function* check(
    threadId: string,
    quietMs: number,
    gate?: Gate
  ) {
    const row = yield* wakeProjection(threadId);
    const queueBusy = gate?.queueBusy === true;

    if (
      row !== null &&
      row.unknownRunStatus === 0 &&
      (row.fallbackReason === null ||
        (queueBusy &&
          row.fallbackReason === "background work may hold completion"))
    ) {
      const proof = wakeCheck({
        now: yield* Clock.currentTimeMillis,
        projection: row,
        queueBusy,
        quietMs,
        thread: {
          activeRunId: row.activeRunId,
          archived: row.archived_at !== null,
          latestRunId: row.run_id,
          pendingRequestCount: row.pendingRequestCount,
          status: row.status,
          threadId,
        },
      });

      if (proof === undefined && gate !== undefined) {
        yield* gate.hold(refusal(row));
      }

      return proof ?? null;
    }

    return yield* fallback(threadId, quietMs, row, gate);
  });

  const send = Effect.fn("T3Relay.deliver")(function* send(
    threadId: string,
    text: string,
    proof: NonNullable<ReturnType<typeof wakeCheck>>
  ) {
    const latest = yield* readProbeProjection(file, threadId).pipe(
      Effect.orElseSucceed(() => null)
    );

    if (
      latest === undefined ||
      latest === null ||
      latest.archived_at !== null ||
      latest.deleted_at !== null ||
      latest.pendingRequestCount !== 0 ||
      latest.activeRunId !== proof.activeRunId ||
      latest.status !== proof.status ||
      (latest.run_id ?? `initial:${latest.created_at}`) !== proof.settledRun
    ) {
      return null;
    }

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

  return { acceptedRun, check, projection, send };
};
